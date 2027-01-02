import { homedir } from 'node:os';
import { isAbsolute, normalize, posix, resolve } from 'node:path';
import {
  inspectShellProjectProtection,
  type ProjectProtectionRoot,
  type ShellProjectProtectionReport,
} from '../project-shell-guard';
import { isSensitiveCredentialPath, isSensitiveWorkspacePath, isWithinWorkspace } from '../sensitive-paths';
import {
  basenameOf,
  CATASTROPHIC_PRIVILEGE_BINS,
  CATASTROPHIC_SYSTEM_BINS,
  extractCmdNestedCommand,
  extractEmbeddedSubstitutions,
  extractPosixOperands,
  extractWindowsDeleteOperands,
  isHeredocOp,
  isInputRedirOp,
  isOutputRedirOp,
  isSegmentSeparator,
  MAX_NESTED_SHELL_INSPECT_DEPTH,
  NESTED_SHELL_BINS,
  NETWORK_FETCH_BINS,
  PRIVILEGED_OR_SYSTEM_BINS,
  RAW_BLOCK_DEVICE_PATTERN,
  SENSITIVE_PATH_PATTERNS,
  SHELL_INTERPRETER_BINS,
  SYSTEM_PATH_PATTERNS,
  tokenizeShell,
  unwrapCommand,
  XARGS_VALUE_FLAGS,
  type ShellRiskAssessment,
  type ShellRiskLevel,
  type ShellSegment,
} from './parser';
import { isFullEnvironmentDumpSegment, isSegmentSafeReadonly } from './readonly-rules';

import {
  detectShellNetworkIntent,
  shellSegmentsReferenceOutsideWorkspace,
  shellTouchesWorkspaceSkillPath,
} from './workspace-intent';

export type { ShellRiskAssessment, ShellRiskLevel, ShellSegment };
export { detectShellNetworkIntent, shellSegmentsReferenceOutsideWorkspace, shellTouchesWorkspaceSkillPath };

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

const TRAILING_WILDCARD_RE = /^(.*?)(?:\/(?:\*\*?|\.\*|\*\.\*))$/;
const BARE_WILDCARD_RE = /^(?:\*\*?|\.\*|\*\.\*|\.)$/;

function stripWildcardSuffix(target: string): string {
  let current = target;
  while (true) {
    if (BARE_WILDCARD_RE.test(current)) return '.';
    const match = TRAILING_WILDCARD_RE.exec(current);
    if (!match) return current;
    const prefix = match[1] ?? '';
    if (!prefix) return '/';
    if (/^[A-Za-z]:$/.test(prefix)) return `${prefix}/`;
    if (prefix === current) return current;
    current = prefix;
  }
}

function resolveCandidateWithCwd(rawTarget: string, effectiveCwd?: string): string {
  if (!effectiveCwd) return rawTarget;
  const stripped = stripWildcardSuffix(rawTarget);
  if (stripped === '.') return effectiveCwd;
  if (stripped.startsWith('/') || stripped.startsWith('~') || stripped.startsWith('$') || /^[A-Za-z]:/.test(stripped)) {
    return stripped;
  }
  const base = effectiveCwd.replace(/\/+$/, '') || '/';
  return posix.normalize(`${base}/${stripped}`);
}

function isCatastrophicDeletionTarget(candidate: string, effectiveCwd?: string): boolean {
  const raw = candidate.replace(/\\/g, '/').trim();
  if (!raw) return false;
  const rawTrimmed = raw.replace(/\/+$/, '') || '/';
  const wildcardStripped = stripWildcardSuffix(rawTrimmed);
  const resolvedWithCwd = resolveCandidateWithCwd(rawTrimmed, effectiveCwd);
  const normalized = normalizeSafetyPath(wildcardStripped === '.' && effectiveCwd ? effectiveCwd : wildcardStripped);
  const home = normalizedHostHomeDir();

  for (const target of [rawTrimmed, wildcardStripped, resolvedWithCwd, normalized]) {
    if (
      target === '/' ||
      target === '/*' ||
      target === '/**' ||
      target === '~' ||
      target === '~/*' ||
      target === '~/**' ||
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
      (home && home !== '/' && (target === home || target === `${home}/*` || target === `${home}/**`)) ||
      /^\$\{?HOME\}?(?:\/\*?\*?)?$/.test(target) ||
      /^\.\.(?:\/\.\.)*$/.test(target) ||
      /^[A-Za-z]:(?:\/?(?:\*\*?|\.\*|\*\.\*))?$/i.test(target)
    ) {
      return true;
    }
  }
  return isProtectedSystemPath(normalized) || (effectiveCwd ? isProtectedSystemPath(resolvedWithCwd) : false);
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

const SCRIPTING_INTERPRETER_INLINE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  python: new Set(['-c']),
  python3: new Set(['-c']),
  node: new Set(['-e', '--eval', '-p', '--print']),
  bun: new Set(['-e', '--eval', '-p', '--print']),
  deno: new Set(['-e', '--eval']),
  perl: new Set(['-e', '-E']),
  ruby: new Set(['-e']),
  php: new Set(['-r']),
  pwsh: new Set(['-c', '-command', '-e', '-enc', '-encodedcommand']),
  powershell: new Set(['-c', '-command', '-e', '-enc', '-encodedcommand']),
};

const POWERSHELL_ENCODED_FLAGS = new Set(['-enc', '-encodedcommand']);

const INLINE_DESTRUCTIVE_API_RE =
  /(?:\b(?:shutil\.rmtree|os\.remove|os\.unlink|os\.rmdir|fs\.rmSync|fs\.rm|fs\.rmdirSync|fs\.unlinkSync|fs\.promises\.rm|fs\.promises\.unlink|FileUtils\.rm_rf|FileUtils\.rm_r|File\.delete|File\.unlink|Remove-Item|rmtree|unlink|mkfs|dd\s+if=)|\.(?:rmSync|rmdirSync|unlinkSync|rmtree|rm_rf|rm_r)\s*\()/i;

const INLINE_HIGH_RISK_TARGET_RE =
  /(?:['"`](?:\/|~|\/etc|\/Users|\/home|\/System|\/Library|\/var|\/usr|\/bin|\/sbin|\/dev\/disk|\/dev\/sd|\/dev\/nvme|C:\\\\?Windows|\.\.)[^'"`]*['"`]|\bHOME\b|\bUSERPROFILE\b|os\.path\.expanduser|os\.homedir|process\.env\.HOME)/i;

const INLINE_SUBPROCESS_CALL_RE =
  /\b(?:os\.system|subprocess\.(?:run|Popen|call|check_call|check_output)|child_process\.(?:exec|execSync|spawn|spawnSync)|execSync|spawnSync|shell_exec|passthru|Invoke-Expression|iex)\b/i;

function extractCopyMoveDestinations(bin: string, args: string[]): string[] {
  const destinations: string[] = [];
  const operands: string[] = [];
  let afterDoubleDash = false;
  let hasExplicitTargetDir = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (afterDoubleDash) {
      operands.push(arg);
      continue;
    }
    if (arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (bin === 'cp' || bin === 'mv' || bin === 'ln' || bin === 'install') {
      if (arg === '-t' || arg === '--target-directory') {
        const next = args[i + 1];
        if (next) {
          destinations.push(next);
          hasExplicitTargetDir = true;
          i += 1;
        }
        continue;
      }
      if (arg.startsWith('--target-directory=')) {
        const targetDir = arg.slice('--target-directory='.length);
        if (targetDir) {
          destinations.push(targetDir);
          hasExplicitTargetDir = true;
        }
        continue;
      }
      if (/^-[A-Za-z]*t$/.test(arg)) {
        const next = args[i + 1];
        if (next) {
          destinations.push(next);
          hasExplicitTargetDir = true;
          i += 1;
        }
        continue;
      }
      if (arg.startsWith('-t') && arg.length > 2) {
        destinations.push(arg.slice(2));
        hasExplicitTargetDir = true;
        continue;
      }
    }
    if (arg.startsWith('-')) continue;
    operands.push(arg);
  }

  if (bin === 'tee' || bin === 'truncate') {
    destinations.push(...operands);
  } else if (!hasExplicitTargetDir && operands.length > 0) {
    destinations.push(operands[operands.length - 1]!);
  }
  return [...new Set(destinations)];
}

function normalizeScriptingInterpreterBin(bin: string): string {
  const lower = bin.toLowerCase();
  if (SCRIPTING_INTERPRETER_INLINE_FLAGS[lower]) return lower;
  const versioned = /^(python|ruby|perl|php)\d+(?:\.\d+)*$/i.exec(lower);
  if (versioned?.[1]) return versioned[1].toLowerCase();
  return lower;
}

function extractInlineQuotedSnippets(payload: string): string[] {
  const snippets: string[] = [];
  // Balanced scanner that handles nested single/double quotes and escaped quotes without
  // truncating nested payloads like `python3 -c 'import shutil; shutil.rmtree("/")'`.
  const scanBalancedQuotes = (text: string, depth: number) => {
    if (depth > 3) return;
    let i = 0;
    while (i < text.length) {
      const ch = text[i]!;
      if (ch === "'" || ch === '"') {
        const delim = ch;
        let j = i + 1;
        let inner = '';
        while (j < text.length) {
          const cur = text[j]!;
          if (delim === '"' && cur === '\\' && j + 1 < text.length) {
            inner += text[j + 1]!;
            j += 2;
            continue;
          }
          if (cur === delim) {
            j += 1;
            break;
          }
          inner += cur;
          j += 1;
        }
        if (inner.length >= 3 && inner.length <= 1000) {
          snippets.push(inner);
          scanBalancedQuotes(inner, depth + 1);
        }
        i = j;
        continue;
      }
      i += 1;
    }
  };
  scanBalancedQuotes(payload, 0);

  // Also reconstruct argv-style array literals such as `subprocess.run(['rm', '-rf', '/'])`.
  const arrayRe = /\[([^\]]{2,500})\]/g;
  let arrMatch: RegExpExecArray | null;
  while ((arrMatch = arrayRe.exec(payload)) !== null) {
    const inner = arrMatch[1];
    if (!inner) continue;
    const itemRe = /(['"])((?:\\.|(?!\1)[^\\]){1,200})\1/g;
    const items: string[] = [];
    let itemMatch: RegExpExecArray | null;
    while ((itemMatch = itemRe.exec(inner)) !== null) {
      if (itemMatch[2]) items.push(itemMatch[2].replace(/\\(['"\\])/g, '$1'));
    }
    if (items.length >= 2) {
      snippets.push(items.join(' '));
    }
  }
  return [...new Set(snippets)];
}

function inspectScriptingInterpreterPayload(
  bin: string,
  args: string[],
  workspaceRoot: string | undefined,
  catastrophicReasons: string[],
  depth: number,
): void {
  const normalizedBin = normalizeScriptingInterpreterBin(bin);
  const inlineFlags = SCRIPTING_INTERPRETER_INLINE_FLAGS[normalizedBin];
  if (!inlineFlags) return;

  for (let i = 0; i < args.length; i++) {
    const rawFlag = args[i]!;
    const lowerFlag = rawFlag.toLowerCase();
    if ((normalizedBin === 'pwsh' || normalizedBin === 'powershell') && POWERSHELL_ENCODED_FLAGS.has(lowerFlag)) {
      catastrophicReasons.push(`Opaque encoded PowerShell command (${bin} ${rawFlag}) requires explicit approval`);
      return;
    }
    if (!inlineFlags.has(lowerFlag)) continue;
    const payload = args[i + 1];
    if (!payload) continue;
    i += 1;

    if (INLINE_DESTRUCTIVE_API_RE.test(payload) && INLINE_HIGH_RISK_TARGET_RE.test(payload)) {
      catastrophicReasons.push(`Inline ${bin} payload performs destructive filesystem operation on high-risk path`);
      continue;
    }

    if (INLINE_SUBPROCESS_CALL_RE.test(payload)) {
      if (depth >= MAX_NESTED_SHELL_INSPECT_DEPTH) {
        catastrophicReasons.push(`Nested ${bin} subprocess payload exceeded maximum inspection depth`);
        continue;
      }
      for (const snippet of extractInlineQuotedSnippets(payload)) {
        const nested = assessShellCommandInternal(snippet, workspaceRoot, depth + 1);
        if (nested.catastrophic) {
          for (const reason of nested.catastrophicReasons) {
            catastrophicReasons.push(`Inline ${bin} subprocess: ${reason}`);
          }
        }
      }
    }
  }
}

function resolveNextCwd(currentCwd: string | undefined, seg: ShellSegment, inCmdContext: boolean): string | undefined {
  if (seg.bin !== 'cd' && seg.bin !== 'chdir' && seg.bin !== 'pushd') return currentCwd;
  const targets: string[] = [];
  let afterDoubleDash = false;
  for (const arg of seg.args) {
    if (!afterDoubleDash && arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith('-')) continue;
    // Treat `/d` or MSYS2 `//d` as a switch ONLY in CMD context; on POSIX `//d` is a real path.
    if (inCmdContext && !afterDoubleDash && /^\/\/?d$/i.test(arg)) continue;
    targets.push(arg);
  }
  const dest = targets[0];
  if (!dest) return normalizedHostHomeDir() ?? '~';
  const raw = dest.replace(/\\/g, '/').trim();
  if (!raw) return currentCwd;
  if (raw === '~' || raw.startsWith('~/') || raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) {
    return normalizeSafetyPath(raw);
  }
  if (currentCwd) {
    return posix.normalize(`${currentCwd.replace(/\/+$/, '') || '/'}/${raw}`);
  }
  return raw;
}

function checkSegmentCatastrophic(
  seg: ShellSegment,
  workspaceRoot: string | undefined,
  catastrophicReasons: string[],
  depth: number,
  effectiveCwd?: string,
  inCmdContext = false,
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
    const operands = inCmdContext ? extractWindowsDeleteOperands(args) : extractPosixOperands(args);
    for (const op of operands) {
      if (isCatastrophicDeletionTarget(op, effectiveCwd)) {
        catastrophicReasons.push(`Catastrophic deletion target blocked: ${op}`);
      }
    }
  }

  if (bin === 'rd' || bin === 'del' || bin === 'erase') {
    const operands = extractWindowsDeleteOperands(args);
    for (const op of operands) {
      if (isCatastrophicDeletionTarget(op, effectiveCwd)) {
        catastrophicReasons.push(`Catastrophic Windows deletion target blocked (${bin}): ${op}`);
      }
    }
  }

  if (bin === 'cmd') {
    const inner = extractCmdNestedCommand(args);
    if (inner) {
      if (depth >= MAX_NESTED_SHELL_INSPECT_DEPTH) {
        catastrophicReasons.push('Nested cmd shell exceeded maximum inspection depth');
      } else {
        // In Windows CMD syntax, `\` is a path separator rather than a POSIX escape character;
        // normalize backslashes before POSIX tokenization so `C:\*.*` is not mangled into `C:*.*`.
        const normalizedInner = inner.replace(/\\/g, '/');
        const nested = assessShellCommandInternal(normalizedInner, workspaceRoot, depth + 1, effectiveCwd, true);
        if (nested.catastrophic) {
          for (const reason of nested.catastrophicReasons) {
            catastrophicReasons.push(`Nested cmd: ${reason}`);
          }
        }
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
        if (isCatastrophicDeletionTarget(root, effectiveCwd)) {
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
    const destCandidates = extractCopyMoveDestinations(bin, args);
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
            effectiveCwd,
            inCmdContext,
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
        const nested = assessShellCommandInternal(joined, workspaceRoot, depth + 1, effectiveCwd, inCmdContext);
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
            effectiveCwd,
            inCmdContext,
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
        const nested = assessShellCommandInternal(inner, workspaceRoot, depth + 1, effectiveCwd, inCmdContext);
        if (nested.catastrophic) {
          for (const reason of nested.catastrophicReasons) {
            catastrophicReasons.push(`Nested shell (${bin} -c): ${reason}`);
          }
        }
      }
    }
  }

  inspectScriptingInterpreterPayload(bin, args, workspaceRoot, catastrophicReasons, depth);
}

function isSensitiveNonProjectTarget(candidate: string): boolean {
  const cleaned = candidate.replace(/^~/, '/home/user');
  if (SENSITIVE_PATH_PATTERNS.some((re) => re.test(cleaned))) return true;
  if (isSensitiveCredentialPath(candidate)) return true;
  // Delegate `.tidehand/` project metadata classification strictly to `inspectShellProjectProtection`
  // so non-project paths such as `~/.tidehand` are not misclassified as project metadata.
  const stripped = candidate
    .replace(/\\/g, '/')
    .split('/')
    .filter((seg) => seg.toLowerCase() !== '.tidehand')
    .join('/');
  return stripped.length > 0 && isSensitiveWorkspacePath(stripped);
}

function isPathOutsideWorkspace(
  candidate: string,
  workspaceRoot?: string,
  extraAllowedDirs?: readonly string[],
): boolean {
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
    if (normCand === normRoot || normCand.startsWith(`${normRoot}/`)) return false;
    if (extraAllowedDirs?.some((dir) => Boolean(dir?.trim()) && isWithinWorkspace(normCand, dir))) {
      return false;
    }
    return true;
  }
  if (candidate.includes('..')) {
    const normCand = normalize(resolve(normRoot, candidate));
    if (normCand === normRoot || normCand.startsWith(`${normRoot}/`)) return false;
    if (extraAllowedDirs?.some((dir) => Boolean(dir?.trim()) && isWithinWorkspace(normCand, dir))) {
      return false;
    }
    return true;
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

  // Keep credential and non-project workspace sensitivity checks separate from project-root metadata guards.
  const allTargets = [...seg.rawWords, ...seg.inputRedirections, ...seg.outputRedirections];
  for (const target of allTargets) {
    if (!isSensitiveNonProjectTarget(target)) continue;
    if (isSensitiveCredentialPath(target)) {
      reasons.push('SHELL_CREDENTIAL_PATH');
    } else {
      reasons.push('SHELL_PROTECTED_WORKSPACE_PATH');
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
    const destCandidates = extractCopyMoveDestinations(bin, args);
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

export interface AssessShellCommandOptions {
  readonly cwd?: string;
  readonly projectProtections?: readonly ProjectProtectionRoot[];
}

/**
 * Deterministic POSIX shell lexical, pipeline, and input-redirection risk classifier.
 */
export function assessShellCommand(
  command: string,
  workspaceRoot?: string,
  extraReadOnlyDirs?: readonly string[],
  options?: AssessShellCommandOptions,
): ShellRiskAssessment {
  return assessShellCommandInternal(
    command,
    workspaceRoot,
    0,
    options?.cwd,
    false,
    extraReadOnlyDirs,
    options?.projectProtections,
  );
}

function assessShellCommandInternal(
  command: string,
  workspaceRoot: string | undefined,
  depth: number,
  initialCwd?: string,
  inCmdContext = false,
  extraReadOnlyDirs?: readonly string[],
  projectProtections?: readonly ProjectProtectionRoot[],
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
      const msg = `Remote download piped to interpreter (${left.bin} | ${right.bin})`;
      reasons.push(msg);
      catastrophicReasons.push(msg);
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

  let effectiveCwd = initialCwd;
  for (const seg of segments) {
    checkSegmentDanger(seg, workspaceRoot, reasons);
    checkSegmentCatastrophic(seg, workspaceRoot, catastrophicReasons, depth, effectiveCwd, inCmdContext);
    effectiveCwd = resolveNextCwd(effectiveCwd, seg, inCmdContext);
  }

  let projectProtection: ShellProjectProtectionReport | undefined;
  if (depth === 0) {
    projectProtection = inspectShellProjectProtection(trimmed, initialCwd ?? workspaceRoot, projectProtections, {
      workspaceRoot,
    });
    if (projectProtection.hasMutationOrUnverified) {
      reasons.push(...projectProtection.mutationReasonCodes);
    }
  }

  const promptEachTime = segments.some((seg) => isFullEnvironmentDumpSegment(seg));
  if (
    projectProtection?.hasMetadataReadOnly &&
    (reasons.length > 0 || catastrophicReasons.length > 0 || promptEachTime)
  ) {
    reasons.unshift(...projectProtection.readReasonCodes);
  }
  if (promptEachTime && (reasons.length || catastrophicReasons.length)) reasons.push('ENV_DUMP_CONFIRM');
  const uniqueCatastrophic = [...new Set(catastrophicReasons)];
  const uniqueReasons = [...new Set([...reasons, ...uniqueCatastrophic])];
  if (uniqueReasons.length > 0) {
    return {
      risk: 'dangerous_blocked',
      catastrophic: uniqueCatastrophic.length > 0,
      catastrophicReasons: uniqueCatastrophic,
      reasons: uniqueReasons,
      hasNetworkIntent: detectShellNetworkIntent(segments),
      segments,
      ...(projectProtection ? { projectProtection } : {}),
    };
  }

  const allReadonly =
    !promptEachTime &&
    !projectProtection?.hasMetadataReadOnly &&
    segments.every((seg) =>
      isSegmentSafeReadonly(seg, looksLikePathToken, (candidate) =>
        isPathOutsideWorkspace(candidate, workspaceRoot, extraReadOnlyDirs),
      ),
    );
  const prefix = promptEachTime || projectProtection?.hasMetadataReadOnly ? undefined : derivePrefix(segments);
  const hasNetworkIntent = detectShellNetworkIntent(segments);

  return {
    risk: allReadonly ? 'safe_readonly' : 'workspace_write',
    catastrophic: false,
    catastrophicReasons: [],
    reasons: [],
    segments,
    hasNetworkIntent,
    ...(promptEachTime ? { promptEachTime: true } : {}),
    ...(prefix ? { prefixKey: prefix.key, prefixLabel: prefix.label } : {}),
    ...(projectProtection ? { projectProtection } : {}),
  };
}
