import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, resolve, sep } from 'node:path';
import { normalizePathForCompare, resolveRealOrParent } from './sensitive-paths';
import {
  extractEmbeddedSubstitutions,
  isInputRedirOp,
  isOutputRedirOp,
  isSegmentSeparator,
  NESTED_SHELL_BINS,
  tokenizeShell,
  unwrapCommand,
} from './shell-guard/parser';
import { isSafeReadonlyAwk, isSafeReadonlyBinWithArgs, isSafeReadonlySed } from './shell-guard/readonly-rules';

const SKILL_EXEC_INTERPRETER_BINS: ReadonlySet<string> = new Set([
  'python',
  'python3',
  'node',
  'tsx',
  'ts-node',
  'deno',
  'bun',
  'uv',
  'ruby',
  'perl',
  'bash',
  'sh',
  'zsh',
]);

const VERSIONED_PYTHON_BIN_RE = /^python3(?:\.\d+)?$/u;
const VERSIONED_PIP_BIN_RE = /^pip3?(?:\.\d+)?$/u;
const SCRIPT_EXT_RE = /\.(?:py|pyw|sh|bash|zsh|js|mjs|cjs|ts|tsx|rb|pl)$/iu;

const SKILL_MUTATING_BINS: ReadonlySet<string> = new Set([
  'rm',
  'rmdir',
  'mv',
  'chmod',
  'chown',
  'chgrp',
  'touch',
  'mkdir',
  'truncate',
  'tee',
  'unlink',
  'shred',
  'chattr',
  'xattr',
  'ln',
]);

const UV_RUN_READONLY_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--with',
  '--with-requirements',
  '--from',
  '--index-url',
  '--extra-index-url',
  '--default-index',
  '--find-links',
  '--env-file',
]);

const UV_RUN_DEST_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-p',
  '--python',
  '--directory',
  '--project',
  '--python-preference',
  '--cache-dir',
  '-C',
  '--with-editable',
]);

const PIP_REQUIREMENT_FLAGS: ReadonlySet<string> = new Set(['-r', '--requirement', '-c', '--constraint']);
const PIP_WRITE_TARGET_FLAGS: ReadonlySet<string> = new Set([
  '-t',
  '--target',
  '--prefix',
  '--root',
  '--src',
  '-p',
  '--python',
]);

const FLAG_VALUE_ASSIGN_RE = /^(--?[A-Za-z0-9_-]+)=(.+)$/s;
const SHELL_VAR_ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;

function isWithinDir(candidate: string, dirPath: string): boolean {
  const realCandidate = normalizePathForCompare(resolveRealOrParent(candidate));
  const realDir = normalizePathForCompare(resolveRealOrParent(dirPath));
  if (realCandidate === realDir) return true;
  const prefix = realDir.endsWith(sep) ? realDir : `${realDir}${sep}`;
  return realCandidate.startsWith(prefix);
}

function isSkillExecInterpreterBin(bin: string): boolean {
  return SKILL_EXEC_INTERPRETER_BINS.has(bin) || VERSIONED_PYTHON_BIN_RE.test(bin);
}

function isPipBin(bin: string): boolean {
  return VERSIONED_PIP_BIN_RE.test(bin);
}

/**
 * Verifies whether a shell command that touches an active managed Skill directory is
 * strictly read-only inspection or safe bundled-script execution (used for unattended
 * schedules, webhooks, and read-only Flows where managed Skill directories cannot be
 * mutated). Rejects output redirections, mutating binaries, symlinks, inline code (`-c`/`-e`),
 * `uv venv`, `uv run` $PATH binaries/write flags, and pip target writes inside `skillDirs`.
 */
export function isReadOnlySkillScriptExecution(command: string, cwd: string, skillDirs: readonly string[]): boolean {
  if (!command.trim() || skillDirs.length === 0) return true;
  const realSkillDirs = skillDirs.filter(Boolean).map((d) => resolveRealOrParent(d));
  if (realSkillDirs.length === 0) return true;
  if (extractEmbeddedSubstitutions(command).unclosed) return false;

  const isInSkill = (candidate: string, baseDir: string): boolean => {
    const abs = isAbsolute(candidate) ? candidate : resolve(baseDir, candidate);
    return realSkillDirs.some((dir) => isWithinDir(abs, dir));
  };

  const wordTouchesSkill = (word: string, baseDir: string): boolean => {
    if (!word) return false;
    const eq = FLAG_VALUE_ASSIGN_RE.exec(word);
    if (eq) return wordTouchesSkill(eq[2]!, baseDir);
    const va = SHELL_VAR_ASSIGN_RE.exec(word);
    if (va) return wordTouchesSkill(va[2]!, baseDir);
    if (!word.includes('/') && !word.includes('\\') && !word.startsWith('.') && !isAbsolute(word)) {
      return false;
    }
    return isInSkill(word, baseDir);
  };

  const isSafeReadonlyPip = (bin: string, args: string[], baseDir: string): boolean => {
    const installArgs =
      isPipBin(bin) && args[0] === 'install'
        ? args.slice(1)
        : bin === 'uv' && args[0] === 'pip' && args[1] === 'install'
          ? args.slice(2)
          : undefined;
    if (!installArgs || installArgs.length === 0) return false;
    if (isInSkill(baseDir, baseDir)) return false;
    let sawSkillReq = false;
    for (let i = 0; i < installArgs.length; i += 1) {
      const arg = installArgs[i]!;
      if (arg === '-e' || arg === '--editable') {
        const next = installArgs[i + 1];
        if (!next || wordTouchesSkill(next, baseDir)) return false;
        i += 1;
        continue;
      }
      if (arg.startsWith('--editable=') || (arg.startsWith('-e') && arg.length > 2)) {
        const val = arg.startsWith('--editable=') ? arg.slice('--editable='.length) : arg.slice(2);
        if (wordTouchesSkill(val, baseDir)) return false;
        continue;
      }
      if (PIP_WRITE_TARGET_FLAGS.has(arg)) {
        const next = installArgs[i + 1];
        if (!next || wordTouchesSkill(next, baseDir)) return false;
        i += 1;
        continue;
      }
      const eq = FLAG_VALUE_ASSIGN_RE.exec(arg);
      if (eq && PIP_WRITE_TARGET_FLAGS.has(eq[1]!)) {
        if (wordTouchesSkill(eq[2]!, baseDir)) return false;
        continue;
      }
      if (PIP_REQUIREMENT_FLAGS.has(arg)) {
        const reqPath = installArgs[i + 1];
        if (!reqPath) return false;
        if (wordTouchesSkill(reqPath, baseDir)) sawSkillReq = true;
        i += 1;
        continue;
      }
      if (eq && PIP_REQUIREMENT_FLAGS.has(eq[1]!)) {
        if (wordTouchesSkill(eq[2]!, baseDir)) sawSkillReq = true;
        continue;
      }
      if ((arg.startsWith('-r') || arg.startsWith('-c')) && arg.length > 2) {
        if (wordTouchesSkill(arg.slice(2), baseDir)) sawSkillReq = true;
        continue;
      }
      if (wordTouchesSkill(arg, baseDir)) return false;
    }
    return sawSkillReq;
  };

  const isSafeInterpreterSegment = (bin: string, args: string[], baseDir: string): boolean => {
    let scanArgs = args;
    const isUv = bin === 'uv';
    if (isUv) {
      if (args[0] === 'pip') return isSafeReadonlyPip(bin, args, baseDir);
      if (args[0] !== 'run') return false;
      scanArgs = args.slice(1);
    }
    let scriptEntry: string | undefined;
    let afterDoubleDash = false;
    for (let i = 0; i < scanArgs.length; i += 1) {
      const arg = scanArgs[i]!;
      if (scriptEntry) continue;
      if (!afterDoubleDash && arg === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash) {
        if (arg === '-') return false;
        if (isUv && UV_RUN_DEST_VALUE_FLAGS.has(arg)) {
          const val = scanArgs[i + 1];
          if (val === undefined || wordTouchesSkill(val, baseDir)) return false;
          i += 1;
          continue;
        }
        if (isUv && UV_RUN_READONLY_VALUE_FLAGS.has(arg)) {
          if (scanArgs[i + 1] === undefined) return false;
          i += 1;
          continue;
        }
        if (isUv && arg.startsWith('--') && arg.includes('=')) {
          const eq = FLAG_VALUE_ASSIGN_RE.exec(arg);
          if (eq && UV_RUN_DEST_VALUE_FLAGS.has(eq[1]!)) {
            if (wordTouchesSkill(eq[2]!, baseDir)) return false;
            continue;
          }
          if (eq && UV_RUN_READONLY_VALUE_FLAGS.has(eq[1]!)) continue;
        }
        if (
          arg === '-c' ||
          arg.startsWith('-c') ||
          arg === '-e' ||
          arg.startsWith('-e') ||
          arg === '-E' ||
          arg.startsWith('-E') ||
          (!isUv && (arg === '-p' || arg.startsWith('-p'))) ||
          arg === '-m' ||
          arg.startsWith('-m') ||
          arg === '--eval' ||
          arg.startsWith('--eval=') ||
          arg === '--print' ||
          arg.startsWith('--print=') ||
          arg === '-i' ||
          /^-[A-Za-z]*i/u.test(arg)
        ) {
          return false;
        }
        if (arg.startsWith('-')) continue;
      }
      if (arg.length > 0) scriptEntry = arg;
    }
    if (!scriptEntry) return false;
    if (isUv) {
      const entryBase = basename(scriptEntry).toLowerCase();
      if (
        SKILL_MUTATING_BINS.has(entryBase) ||
        NESTED_SHELL_BINS.has(entryBase) ||
        isSkillExecInterpreterBin(entryBase) ||
        isPipBin(entryBase)
      ) {
        return false;
      }
      const hasPathSep = scriptEntry.includes('/') || scriptEntry.includes('\\');
      if (!hasPathSep && !SCRIPT_EXT_RE.test(scriptEntry)) return false;
      const absScript = isAbsolute(scriptEntry) ? scriptEntry : resolve(baseDir, scriptEntry);
      if (existsSync(absScript)) {
        try {
          if (statSync(absScript).isDirectory()) return false;
        } catch {
          return false;
        }
      } else if (!hasPathSep || !SCRIPT_EXT_RE.test(scriptEntry)) {
        return false;
      }
    }
    return isInSkill(scriptEntry, baseDir);
  };

  const home = homedir();
  const { tokens } = tokenizeShell(command);
  let trackedCwd = resolve(cwd);
  let segmentWords: string[] = [];
  let outputRedirs: string[] = [];
  let pendingRedir: 'out' | 'in' | null = null;

  const flush = (): boolean => {
    if (segmentWords.length === 0 && outputRedirs.length === 0) {
      pendingRedir = null;
      return true;
    }
    const baseDir = trackedCwd;
    for (const redir of outputRedirs) {
      if (isInSkill(redir, baseDir)) return false;
    }

    let assignEnd = 0;
    while (assignEnd < segmentWords.length && SHELL_VAR_ASSIGN_RE.test(segmentWords[assignEnd]!)) {
      assignEnd += 1;
    }
    if (assignEnd === segmentWords.length) {
      segmentWords = [];
      outputRedirs = [];
      pendingRedir = null;
      return true;
    }

    const { bin, args } = unwrapCommand(segmentWords);
    const rawCmdToken = segmentWords[assignEnd];
    const touchesSkill = isInSkill(baseDir, baseDir) || segmentWords.some((w) => wordTouchesSkill(w, baseDir));

    if (bin === 'cd') {
      const target = args.find((a) => !a.startsWith('-'));
      trackedCwd = !target ? home : resolve(baseDir, target);
      segmentWords = [];
      outputRedirs = [];
      pendingRedir = null;
      return true;
    }

    if (touchesSkill) {
      if (!bin || SKILL_MUTATING_BINS.has(bin)) return false;
      const allowed =
        isSafeReadonlyBinWithArgs(bin, args) ||
        (bin === 'sed' && isSafeReadonlySed(args)) ||
        (bin === 'awk' && isSafeReadonlyAwk(args)) ||
        (isPipBin(bin) && isSafeReadonlyPip(bin, args, baseDir)) ||
        (isSkillExecInterpreterBin(bin) && isSafeInterpreterSegment(bin, args, baseDir)) ||
        Boolean(
          rawCmdToken && (rawCmdToken.includes('/') || rawCmdToken.includes('\\')) && isInSkill(rawCmdToken, baseDir),
        );
      if (!allowed) return false;
    }

    segmentWords = [];
    outputRedirs = [];
    pendingRedir = null;
    return true;
  };

  for (const tok of tokens) {
    if (tok.kind === 'op') {
      if (isSegmentSeparator(tok.value)) {
        if (!flush()) return false;
      } else if (isOutputRedirOp(tok.value)) {
        pendingRedir = 'out';
      } else if (isInputRedirOp(tok.value)) {
        pendingRedir = 'in';
      } else {
        pendingRedir = null;
      }
      continue;
    }
    if (pendingRedir === 'out') {
      outputRedirs.push(tok.value);
      pendingRedir = null;
    } else if (pendingRedir === 'in') {
      pendingRedir = null;
    } else {
      segmentWords.push(tok.value);
    }
  }
  return flush();
}
