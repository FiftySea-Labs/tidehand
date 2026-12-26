import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, resolve, sep } from 'node:path';
import { isSensitiveCredentialPath, normalizePathForCompare, resolveRealOrParent } from './sensitive-paths';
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

const TIDEHAND_DB_RE = /\b(?:tidehand\.db|workspace\.sqlite|state\.sqlite)(?:-wal|-shm)?\b/i;

const COPY_STYLE_BINS: ReadonlySet<string> = new Set(['cp', 'install', 'rsync']);

const COPY_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-S',
  '--suffix',
  '-m',
  '-o',
  '-g',
  '--owner',
  '--group',
  '--mode',
]);

const VAR_DECL_BINS: ReadonlySet<string> = new Set(['export', 'local', 'readonly', 'declare', 'typeset']);
const PIPELINE_EXEC_BINS: ReadonlySet<string> = new Set(['xargs', 'eval', 'source', '.']);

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
const UV_SCRIPT_EXT_RE = /\.(?:py|pyw|sh|bash|zsh|js|mjs|cjs|ts|tsx|rb|pl)$/iu;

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

function isSkillExecInterpreterBin(bin: string): boolean {
  return SKILL_EXEC_INTERPRETER_BINS.has(bin) || VERSIONED_PYTHON_BIN_RE.test(bin);
}

function isPipBin(bin: string): boolean {
  return VERSIONED_PIP_BIN_RE.test(bin);
}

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

const SHELL_VAR_ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;
const FLAG_VALUE_ASSIGN_RE = /^(--?[A-Za-z0-9_-]+)=(.+)$/s;
const DD_IF_RE = /^if=(.+)$/is;
const DD_OF_RE = /^of=(.+)$/is;
const MAX_GUARD_DEPTH = 3;

type DataRootPathClass = 'outside' | 'own_workspace' | 'allowed_readonly' | 'allowed_skill_exec' | 'forbidden';

export interface DataRootShellGuardOptions {
  /**
   * Active enabled managed skill roots under `<dataRoot>/skills/<slug>`.
   * When `allowSkillMutations` is omitted/false, operations touching these directories are restricted
   * to read-only inspection and safe script execution. When `allowSkillMutations` is true (eligible
   * Owner non-strict runs), writes and dependency installs (`uv venv`, `uv pip install`, `pip`,
   * runtime config files) strictly inside these directories are allowed past `data_root_protected`
   * and delegated to normal permission policy (`trusted` auto-allows; `ask`/`workspace_auto` prompt).
   */
  readonly allowedSkillExecDirs?: readonly string[];
  readonly allowSkillMutations?: boolean;
  /**
   * Owner's own BOT sandbox roots (`<dataRoot>/bots/<ownBotId>`) allowed for normal workspace
   * operations in project-bound sessions, while preserving all zero-floor hard-denies (`ln`,
   * `..` escapes, DB/vault/token/sibling-BOT access).
   */
  readonly writableOwnSandboxDirs?: readonly string[];
}

function isWithinDir(candidate: string, dirPath: string): boolean {
  const realCandidate = normalizePathForCompare(resolveRealOrParent(candidate));
  const realDir = normalizePathForCompare(resolveRealOrParent(dirPath));
  if (realCandidate === realDir) return true;
  const prefix = realDir.endsWith(sep) ? realDir : `${realDir}${sep}`;
  return realCandidate.startsWith(prefix);
}

function hasComplexParamExpansionOnVars(raw: string, watchedVars: ReadonlySet<string>): boolean {
  if (watchedVars.size === 0 || !raw.includes('${')) return false;
  const re = /\$\{([^}]*)\}/g;
  let match: RegExpExecArray | null = re.exec(raw);
  while (match !== null) {
    const body = match[1]!;
    for (const name of watchedVars) {
      if (body === name) continue;
      // Reject `${d%/*}`, `${d#...}`, `${d/...}`, `${d:0:5}`, `${!d}`, `${#d}`, etc.
      if (body.startsWith(name) && body.length > name.length && !/^[A-Za-z0-9_]/.test(body[name.length]!)) {
        return true;
      }
      if ((body.startsWith('!') || body.startsWith('#')) && body.slice(1).startsWith(name)) {
        return true;
      }
    }
    match = re.exec(raw);
  }
  return false;
}

function expandHomeAndVars(token: string, home: string, shellVars: ReadonlyMap<string, string>): string {
  let out = token;
  if (shellVars.size > 0 && out.includes('$')) {
    out = out.replace(
      /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)(?=$|[^A-Za-z0-9_])/g,
      (match, braced: string | undefined, bare: string | undefined) => {
        const key = braced ?? bare;
        if (key && shellVars.has(key)) return shellVars.get(key)!;
        return match;
      },
    );
  }
  if (out === '~' || out === '$HOME' || out === '$' + '{HOME}') return home;
  if (out.startsWith('~/')) return resolve(home, out.slice(2));
  return out.replace(/\$\{HOME\}|\$HOME(?=$|[\\/])/g, home);
}

function extractRawPathCandidate(text: string, startIdx: number, prefixLen: number): string {
  const openQuote =
    startIdx > 0 && (text[startIdx - 1] === "'" || text[startIdx - 1] === '"') ? text[startIdx - 1] : null;
  let end = startIdx + prefixLen;
  while (end < text.length) {
    const ch = text[end]!;
    if (openQuote) {
      if (ch === openQuote || /[;|&()<>`\n\r]/.test(ch)) break;
    } else if (/[\s'"`;|&()<>`\n\r]/.test(ch)) {
      break;
    }
    end += 1;
  }
  return text.slice(startIdx, end);
}

/**
 * Token-level check for whether a shell command references TideHand's internal
 * `dataRoot` (including via concatenated quotes, `$HOME`, `cd` chains, variable
 * assignments, substitutions, or relative `..` traversal) outside the executor's
 * own workspace and explicitly allowed read-only files/directories.
 *
 * Read-only allowlisted targets (`allowedDataRootFiles` / `allowedDataRootReadDirs`)
 * are enforced via a strict fail-closed safe-consumer allowlist: only pure read-only
 * commands (`SAFE_READONLY_BINS`) and verified source-only copy/extract commands
 * (`cp`, `install`, `rsync`, `dd if=`, `unzip`, read-only `tar -x/-t`) may touch them.
 * All other binaries, output redirections, `cd`, pipeline executors (`xargs`/`eval`),
 * inline scripts embedding `dataRoot`, complex parameter expansions, and traversal or
 * symlink escapes are hard-denied.
 */
export function shellReferencesDataRoot(
  command: string,
  dataRoot: string | undefined,
  cwd: string,
  ownWorkspacePath?: string | readonly string[],
  allowedDataRootFiles?: readonly string[],
  allowedDataRootReadDirs?: readonly string[],
  depth = 0,
  inheritedVars?: ReadonlyMap<string, string>,
  inheritedAllowedReadOnlyVars?: ReadonlySet<string>,
  options?: DataRootShellGuardOptions,
): boolean {
  if (!command.trim()) return false;
  if (TIDEHAND_DB_RE.test(command)) return true;
  if (!dataRoot) return false;

  const realDataRoot = resolveRealOrParent(dataRoot);
  const rawOwnWorkspaces = Array.isArray(ownWorkspacePath)
    ? ownWorkspacePath
    : ownWorkspacePath
      ? [ownWorkspacePath]
      : [];
  const realOwnWorkspaces = rawOwnWorkspaces
    .filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
    .map((entry) => resolveRealOrParent(entry))
    // Never allow `dataRoot` itself or any ancestor of `dataRoot` as an own-workspace exemption.
    .filter((entry) => !isWithinDir(realDataRoot, entry));
  const realAllowedFiles =
    allowedDataRootFiles && allowedDataRootFiles.length > 0
      ? new Set(
          allowedDataRootFiles
            .filter(Boolean)
            .map((filePath) => normalizePathForCompare(resolveRealOrParent(filePath))),
        )
      : undefined;
  const realAllowedReadDirs =
    allowedDataRootReadDirs && allowedDataRootReadDirs.length > 0
      ? allowedDataRootReadDirs
          .filter(Boolean)
          .map((dirPath) => resolveRealOrParent(dirPath))
          .filter((entry) => !isWithinDir(realDataRoot, entry))
      : undefined;
  const realAllowedSkillExecDirs =
    options?.allowedSkillExecDirs && options.allowedSkillExecDirs.length > 0
      ? options.allowedSkillExecDirs
          .filter(Boolean)
          .map((dirPath) => resolveRealOrParent(dirPath))
          .filter((entry) => !isWithinDir(realDataRoot, entry))
      : undefined;
  const realWritableOwnSandboxDirs =
    options?.writableOwnSandboxDirs && options.writableOwnSandboxDirs.length > 0
      ? options.writableOwnSandboxDirs
          .filter(Boolean)
          .map((dirPath) => resolveRealOrParent(dirPath))
          .filter((entry) => !isWithinDir(realDataRoot, entry))
      : undefined;
  const home = homedir();

  const isAlwaysBlockedPath = (resolved: string): boolean => {
    if (TIDEHAND_DB_RE.test(resolved)) return true;
    if (isSensitiveCredentialPath(resolved)) return true;
    if (basename(resolved).toLowerCase() === 'auth.json') return true;
    return false;
  };

  const isAllowedReadOnlyPath = (resolved: string): boolean => {
    if (isAlwaysBlockedPath(resolved)) return false;
    if (realAllowedFiles?.has(normalizePathForCompare(resolved))) return true;
    if (realAllowedReadDirs?.some((dir) => isWithinDir(resolved, dir))) return true;
    return false;
  };

  const isAllowedSkillExecPath = (resolved: string): boolean => {
    if (isAlwaysBlockedPath(resolved)) return false;
    if (realAllowedSkillExecDirs?.some((dir) => isWithinDir(resolved, dir))) return true;
    return false;
  };

  const classifyPath = (candidate: string, baseDir: string): DataRootPathClass => {
    const absCandidate = isAbsolute(candidate) ? candidate : resolve(baseDir, candidate);
    const resolved = resolveRealOrParent(absCandidate);
    if (TIDEHAND_DB_RE.test(resolved)) return 'forbidden';
    if (!isWithinDir(resolved, realDataRoot)) return 'outside';
    if (realOwnWorkspaces.some((dir) => isWithinDir(resolved, dir))) return 'own_workspace';
    if (realWritableOwnSandboxDirs?.some((dir) => isWithinDir(resolved, dir)) && !isAlwaysBlockedPath(resolved)) {
      return 'own_workspace';
    }
    if (isAllowedReadOnlyPath(resolved)) return 'allowed_readonly';
    if (isAllowedSkillExecPath(resolved)) {
      return options?.allowSkillMutations ? 'own_workspace' : 'allowed_skill_exec';
    }
    return 'forbidden';
  };

  const classifyWordAsPath = (expanded: string, baseDir: string): DataRootPathClass => {
    if (!expanded) return 'outside';
    if (TIDEHAND_DB_RE.test(expanded)) return 'forbidden';

    // Strip `KEY=VALUE` / `--flag=VALUE` wrapper once to inspect the path operand.
    const flagAssign = FLAG_VALUE_ASSIGN_RE.exec(expanded);
    if (flagAssign) {
      return classifyWordAsPath(flagAssign[2]!, baseDir);
    }
    const varAssign = SHELL_VAR_ASSIGN_RE.exec(expanded);
    if (varAssign) {
      return classifyWordAsPath(varAssign[2]!, baseDir);
    }

    const compareExpanded = normalizePathForCompare(expanded);
    const compareDataRoot = normalizePathForCompare(dataRoot);
    const compareRealDataRoot = normalizePathForCompare(realDataRoot);
    const embedsDataRoot = compareExpanded.includes(compareDataRoot) || compareExpanded.includes(compareRealDataRoot);
    if (embedsDataRoot) {
      // Never resolve an inline script or compound expression containing dataRoot relative to ownWorkspacePath.
      if (!isAbsolute(expanded) || /['"`\n\r;()]/.test(expanded) || expanded.includes('$(')) {
        return 'forbidden';
      }
      // Reject a single token that embeds multiple occurrences of dataRoot.
      const needle = compareExpanded.includes(compareDataRoot) ? compareDataRoot : compareRealDataRoot;
      const firstIdx = compareExpanded.indexOf(needle);
      if (firstIdx >= 0 && compareExpanded.indexOf(needle, firstIdx + needle.length) >= 0) {
        return 'forbidden';
      }
      const cls = classifyPath(expanded, baseDir);
      return cls === 'outside' ? 'forbidden' : cls;
    }

    const looksLikePath =
      expanded.includes('/') || expanded.includes('\\') || expanded.startsWith('.') || isAbsolute(expanded);
    if (!looksLikePath) return 'outside';
    return classifyPath(expanded, baseDir);
  };

  // Fail closed on unclosed command/process substitutions when dataRoot or allowlisted vars are in play.
  const topSubs = extractEmbeddedSubstitutions(command);
  if (topSubs.unclosed) return true;

  const { tokens } = tokenizeShell(command);
  let trackedCwd = resolve(cwd);
  const shellVars = new Map<string, string>(inheritedVars);
  const allowedReadOnlyVars = new Set<string>(inheritedAllowedReadOnlyVars);
  let segmentWords: Array<{ value: string; hasSubstitution: boolean }> = [];
  let segmentOutputRedirs: Array<{ value: string; hasSubstitution: boolean }> = [];
  let segmentInputRedirs: Array<{ value: string; hasSubstitution: boolean }> = [];
  let pendingRedir: 'out' | 'in' | null = null;
  let anySegmentTouchedAllowedReadOnly = false;
  let anySegmentHasPipelineExec = false;

  const inspectWordSubstitutions = (rawWord: string, baseDir: string): boolean => {
    const subs = extractEmbeddedSubstitutions(rawWord);
    if (subs.unclosed) return true;
    for (const sub of subs.substitutions) {
      if (depth >= MAX_GUARD_DEPTH) return true;
      if (
        shellReferencesDataRoot(
          sub,
          dataRoot,
          baseDir,
          ownWorkspacePath,
          allowedDataRootFiles,
          allowedDataRootReadDirs,
          depth + 1,
          shellVars,
          allowedReadOnlyVars,
          options,
        )
      ) {
        return true;
      }
    }
    return false;
  };

  const isReadOnlyOrForbiddenDest = (cls: DataRootPathClass): boolean =>
    cls === 'allowed_readonly' || cls === 'allowed_skill_exec' || cls === 'forbidden';

  const isAllowedCopyStyleConsumer = (bin: string, expandedArgs: string[], baseDir: string): boolean => {
    if (bin === 'rsync' && expandedArgs.some((arg) => arg === '--remove-source-files')) {
      return false;
    }
    let hasTargetDirFlag = false;
    const positionals: string[] = [];
    let afterDoubleDash = false;
    for (let i = 0; i < expandedArgs.length; i += 1) {
      const arg = expandedArgs[i]!;
      if (!afterDoubleDash && arg === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash && arg.startsWith('-') && arg.length > 1) {
        if (arg === '--target-directory') {
          hasTargetDirFlag = true;
          const targetVal = expandedArgs[i + 1];
          if (targetVal === undefined) return false;
          if (isReadOnlyOrForbiddenDest(classifyWordAsPath(targetVal, baseDir))) return false;
          i += 1;
          continue;
        }
        if (arg.startsWith('--target-directory=')) {
          hasTargetDirFlag = true;
          const targetVal = arg.slice('--target-directory='.length);
          if (isReadOnlyOrForbiddenDest(classifyWordAsPath(targetVal, baseDir))) return false;
          continue;
        }
        if (arg.startsWith('--')) {
          if (COPY_VALUE_FLAGS.has(arg) && i + 1 < expandedArgs.length) i += 1;
          continue;
        }
        // Short flag cluster (e.g. `-n`, `-nt`, `-t/dir`, `-nt/dir`)
        const flags = arg.slice(1);
        let consumedNext = false;
        for (let f = 0; f < flags.length; f += 1) {
          const ch = flags[f]!;
          if ((bin === 'cp' || bin === 'install') && ch === 't') {
            hasTargetDirFlag = true;
            const inlineVal = flags.slice(f + 1);
            const targetVal = inlineVal.length > 0 ? inlineVal : expandedArgs[i + 1];
            if (targetVal === undefined) return false;
            if (isReadOnlyOrForbiddenDest(classifyWordAsPath(targetVal, baseDir))) return false;
            if (inlineVal.length === 0) consumedNext = true;
            break;
          }
          if (bin === 'install' && (ch === 'm' || ch === 'o' || ch === 'g' || ch === 'S')) {
            if (f + 1 === flags.length && i + 1 < expandedArgs.length) consumedNext = true;
            break;
          }
          if (bin === 'cp' && ch === 'S') {
            if (f + 1 === flags.length && i + 1 < expandedArgs.length) consumedNext = true;
            break;
          }
        }
        if (consumedNext) i += 1;
        continue;
      }
      positionals.push(arg);
    }
    if (!hasTargetDirFlag) {
      if (positionals.length < 2) return false;
      const dest = positionals[positionals.length - 1]!;
      if (isReadOnlyOrForbiddenDest(classifyWordAsPath(dest, baseDir))) return false;
    }
    return true;
  };

  const isAllowedTarConsumer = (expandedArgs: string[], baseDir: string): boolean => {
    let sawExtractOrList = false;
    let sawMutatingMode = false;
    for (let i = 0; i < expandedArgs.length; i += 1) {
      const arg = expandedArgs[i]!;
      if (arg === '--') break;
      if (arg === '--extract' || arg === '--get' || arg === '--list') {
        sawExtractOrList = true;
        continue;
      }
      if (arg === '--create' || arg === '--append' || arg === '--update' || arg === '--delete') {
        sawMutatingMode = true;
        continue;
      }
      if (arg === '--directory') {
        const dirVal = expandedArgs[i + 1];
        if (dirVal === undefined) return false;
        if (isReadOnlyOrForbiddenDest(classifyWordAsPath(dirVal, baseDir))) return false;
        i += 1;
        continue;
      }
      if (arg.startsWith('--directory=')) {
        if (isReadOnlyOrForbiddenDest(classifyWordAsPath(arg.slice('--directory='.length), baseDir))) return false;
        continue;
      }
      if (arg.startsWith('-') && !arg.startsWith('--') && arg.length > 1) {
        const flags = arg.slice(1);
        for (let f = 0; f < flags.length; f += 1) {
          const ch = flags[f]!;
          if (ch === 'x' || ch === 't') sawExtractOrList = true;
          if (ch === 'c' || ch === 'r' || ch === 'u') sawMutatingMode = true;
          if (ch === 'C') {
            const inlineVal = flags.slice(f + 1);
            const dirVal = inlineVal.length > 0 ? inlineVal : expandedArgs[i + 1];
            if (dirVal === undefined) return false;
            if (isReadOnlyOrForbiddenDest(classifyWordAsPath(dirVal, baseDir))) return false;
            if (inlineVal.length === 0) i += 1;
            break;
          }
          if (ch === 'f') {
            if (f + 1 === flags.length) i += 1;
            break;
          }
        }
      }
    }
    return sawExtractOrList && !sawMutatingMode;
  };

  const isAllowedUnzipConsumer = (expandedArgs: string[], baseDir: string): boolean => {
    for (let i = 0; i < expandedArgs.length; i += 1) {
      const arg = expandedArgs[i]!;
      if (arg === '-d') {
        const dirVal = expandedArgs[i + 1];
        if (dirVal === undefined) return false;
        if (isReadOnlyOrForbiddenDest(classifyWordAsPath(dirVal, baseDir))) return false;
        i += 1;
      } else if (arg.startsWith('-d') && arg.length > 2) {
        if (isReadOnlyOrForbiddenDest(classifyWordAsPath(arg.slice(2), baseDir))) return false;
      }
    }
    return true;
  };

  const isAllowedDdConsumer = (expandedArgs: string[], baseDir: string): boolean => {
    for (const arg of expandedArgs) {
      const ofMatch = DD_OF_RE.exec(arg);
      if (ofMatch) {
        if (isReadOnlyOrForbiddenDest(classifyWordAsPath(ofMatch[1]!, baseDir))) return false;
        continue;
      }
      if (DD_IF_RE.test(arg)) continue;
      const cls = classifyWordAsPath(arg, baseDir);
      if (cls === 'allowed_readonly' || cls === 'allowed_skill_exec') return false;
    }
    return true;
  };

  const isSafeConsumerForAllowedReadOnly = (bin: string, expandedArgs: string[], baseDir: string): boolean => {
    if (!bin) return false;
    if (isSafeReadonlyBinWithArgs(bin, expandedArgs)) return true;
    if (COPY_STYLE_BINS.has(bin)) return isAllowedCopyStyleConsumer(bin, expandedArgs, baseDir);
    if (bin === 'dd') return isAllowedDdConsumer(expandedArgs, baseDir);
    if (bin === 'unzip') return isAllowedUnzipConsumer(expandedArgs, baseDir);
    if (bin === 'tar') return isAllowedTarConsumer(expandedArgs, baseDir);
    return false;
  };

  const isSafeReadonlyPipInstall = (bin: string, expandedArgs: string[], baseDir: string): boolean => {
    let installArgs: string[] | undefined;
    if (isPipBin(bin) && expandedArgs[0] === 'install') {
      installArgs = expandedArgs.slice(1);
    } else if (bin === 'uv' && expandedArgs[0] === 'pip' && expandedArgs[1] === 'install') {
      installArgs = expandedArgs.slice(2);
    }
    if (!installArgs || installArgs.length === 0) return false;
    if (isReadOnlyOrForbiddenDest(classifyPath(baseDir, baseDir))) return false;
    let sawAllowedReqFile = false;
    for (let i = 0; i < installArgs.length; i += 1) {
      const arg = installArgs[i]!;
      if (arg === '-e' || arg === '--editable') {
        const nextVal = installArgs[i + 1];
        if (!nextVal || isReadOnlyOrForbiddenDest(classifyWordAsPath(nextVal, baseDir))) return false;
        i += 1;
        continue;
      }
      if (arg.startsWith('--editable=') || (arg.startsWith('-e') && arg.length > 2)) {
        const val = arg.startsWith('--editable=') ? arg.slice('--editable='.length) : arg.slice(2);
        if (isReadOnlyOrForbiddenDest(classifyWordAsPath(val, baseDir))) return false;
        continue;
      }
      if (PIP_WRITE_TARGET_FLAGS.has(arg)) {
        const nextVal = installArgs[i + 1];
        if (!nextVal || isReadOnlyOrForbiddenDest(classifyWordAsPath(nextVal, baseDir))) return false;
        i += 1;
        continue;
      }
      const eqFlag = FLAG_VALUE_ASSIGN_RE.exec(arg);
      if (eqFlag && PIP_WRITE_TARGET_FLAGS.has(eqFlag[1]!)) {
        if (isReadOnlyOrForbiddenDest(classifyWordAsPath(eqFlag[2]!, baseDir))) return false;
        continue;
      }
      if (PIP_REQUIREMENT_FLAGS.has(arg)) {
        const reqPath = installArgs[i + 1];
        if (!reqPath) return false;
        const cls = classifyWordAsPath(reqPath, baseDir);
        if (cls === 'forbidden') return false;
        if (cls === 'allowed_skill_exec' || cls === 'allowed_readonly') sawAllowedReqFile = true;
        i += 1;
        continue;
      }
      if (eqFlag && PIP_REQUIREMENT_FLAGS.has(eqFlag[1]!)) {
        const cls = classifyWordAsPath(eqFlag[2]!, baseDir);
        if (cls === 'forbidden') return false;
        if (cls === 'allowed_skill_exec' || cls === 'allowed_readonly') sawAllowedReqFile = true;
        continue;
      }
      if ((arg.startsWith('-r') || arg.startsWith('-c')) && arg.length > 2) {
        const cls = classifyWordAsPath(arg.slice(2), baseDir);
        if (cls === 'forbidden') return false;
        if (cls === 'allowed_skill_exec' || cls === 'allowed_readonly') sawAllowedReqFile = true;
        continue;
      }
      if (isReadOnlyOrForbiddenDest(classifyWordAsPath(arg, baseDir))) {
        return false;
      }
    }
    return sawAllowedReqFile;
  };

  const isSafeSkillInterpreterInvocation = (bin: string, expandedArgs: string[], baseDir: string): boolean => {
    let scanArgs = expandedArgs;
    const isUvRun = bin === 'uv';
    if (isUvRun) {
      if (expandedArgs[0] === 'pip') {
        return isSafeReadonlyPipInstall(bin, expandedArgs, baseDir);
      }
      // Only allow `uv run <script-inside-skill-dir> ...`, rejecting `uv venv` etc. in read-only mode.
      if (expandedArgs[0] !== 'run') return false;
      scanArgs = expandedArgs.slice(1);
    }
    if (NESTED_SHELL_BINS.has(bin)) {
      // Nested shells invoking a `-c` command were already recursively verified above.
      const hasInlineC = scanArgs.some((arg) => arg === '-c' || /^-[A-Za-z]*c$/u.test(arg));
      if (hasInlineC) return true;
    }
    let scriptEntry: string | undefined;
    let afterDoubleDash = false;
    for (let i = 0; i < scanArgs.length; i += 1) {
      const arg = scanArgs[i]!;
      if (scriptEntry) {
        // Arguments after the script path belong to the script itself, not the interpreter.
        continue;
      }
      if (!afterDoubleDash && arg === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash) {
        if (arg === '-') return false;
        if (isUvRun && UV_RUN_DEST_VALUE_FLAGS.has(arg)) {
          const val = scanArgs[i + 1];
          if (val === undefined || isReadOnlyOrForbiddenDest(classifyWordAsPath(val, baseDir))) return false;
          i += 1;
          continue;
        }
        if (isUvRun && UV_RUN_READONLY_VALUE_FLAGS.has(arg)) {
          const val = scanArgs[i + 1];
          if (val === undefined) return false;
          if (classifyWordAsPath(val, baseDir) === 'forbidden') return false;
          i += 1;
          continue;
        }
        if (isUvRun && arg.startsWith('--') && arg.includes('=')) {
          const eq = FLAG_VALUE_ASSIGN_RE.exec(arg);
          if (eq && UV_RUN_DEST_VALUE_FLAGS.has(eq[1]!)) {
            if (isReadOnlyOrForbiddenDest(classifyWordAsPath(eq[2]!, baseDir))) return false;
            continue;
          }
          if (eq && UV_RUN_READONLY_VALUE_FLAGS.has(eq[1]!)) {
            if (classifyWordAsPath(eq[2]!, baseDir) === 'forbidden') return false;
            continue;
          }
        }
        if (
          arg === '-c' ||
          arg.startsWith('-c') ||
          arg === '-e' ||
          arg.startsWith('-e') ||
          arg === '-E' ||
          arg.startsWith('-E') ||
          (!isUvRun && (arg === '-p' || arg.startsWith('-p'))) ||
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
      if (arg.length > 0) {
        scriptEntry = arg;
      }
    }
    // Require the actual script entry operand (first non-flag token) to live strictly inside `allowedSkillExecDirs`
    // so `cd <skillDir> && python3 /tmp/mutate.py` cannot execute an external script against the skill directory.
    if (!scriptEntry) return false;
    if (isUvRun) {
      // `uv run` resolves bare command names via $PATH (`uv run rm ...`, `uv run python3 -c ...`, `uv run bash -c ...`).
      // In read-only mode, reject any bare executable/interpreter/mutating binary and require an actual script file
      // inside `allowedSkillExecDirs` (never a directory or $PATH binary).
      const entryBase = basename(scriptEntry).toLowerCase();
      if (
        SKILL_MUTATING_BINS.has(entryBase) ||
        NESTED_SHELL_BINS.has(entryBase) ||
        PIPELINE_EXEC_BINS.has(entryBase) ||
        isSkillExecInterpreterBin(entryBase) ||
        isPipBin(entryBase)
      ) {
        return false;
      }
      const hasPathSep = scriptEntry.includes('/') || scriptEntry.includes('\\');
      if (!hasPathSep && !UV_SCRIPT_EXT_RE.test(scriptEntry)) return false;
      const absScript = isAbsolute(scriptEntry) ? scriptEntry : resolve(baseDir, scriptEntry);
      if (existsSync(absScript)) {
        try {
          if (statSync(absScript).isDirectory()) return false;
        } catch {
          return false;
        }
      } else if (!hasPathSep || !UV_SCRIPT_EXT_RE.test(scriptEntry)) {
        return false;
      }
    }
    return classifyPath(scriptEntry, baseDir) === 'allowed_skill_exec';
  };

  const isSafeConsumerForAllowedSkillExec = (
    bin: string,
    rawCmdToken: string | undefined,
    expandedArgs: string[],
    baseDir: string,
  ): boolean => {
    if (!bin) return false;
    if (SKILL_MUTATING_BINS.has(bin)) return false;
    if (isSafeConsumerForAllowedReadOnly(bin, expandedArgs, baseDir)) return true;
    if (bin === 'cd') return true;
    if (bin === 'sed') return isSafeReadonlySed(expandedArgs);
    if (bin === 'awk') return isSafeReadonlyAwk(expandedArgs);
    if (isPipBin(bin)) {
      return isSafeReadonlyPipInstall(bin, expandedArgs, baseDir);
    }
    if (isSkillExecInterpreterBin(bin)) {
      return isSafeSkillInterpreterInvocation(bin, expandedArgs, baseDir);
    }
    if (rawCmdToken) {
      const expandedBin = expandHomeAndVars(rawCmdToken, home, shellVars);
      if (classifyWordAsPath(expandedBin, baseDir) === 'allowed_skill_exec') return true;
    }
    return false;
  };

  const flushSegment = (): boolean => {
    if (segmentWords.length === 0 && segmentOutputRedirs.length === 0 && segmentInputRedirs.length === 0) {
      pendingRedir = null;
      return false;
    }

    const baseDir = trackedCwd;
    const rawValues = segmentWords.map((w) => w.value);

    // Check complex parameter expansions on any tracked allowlisted variable before expansion.
    for (const tok of [...segmentWords, ...segmentOutputRedirs, ...segmentInputRedirs]) {
      if (hasComplexParamExpansionOnVars(tok.value, allowedReadOnlyVars)) return true;
      if (tok.hasSubstitution && inspectWordSubstitutions(tok.value, baseDir)) return true;
    }

    // Output redirections can NEVER target dataRoot outside ownWorkspacePath (even if allowlisted read-only or skill).
    // Always resolve bare filenames against `baseDir` via `classifyPath` so `cd <skillDir> && echo x > SKILL.md` is blocked.
    for (const redir of segmentOutputRedirs) {
      const expanded = expandHomeAndVars(redir.value, home, shellVars);
      const cls = classifyPath(expanded, baseDir);
      if (cls === 'forbidden' || cls === 'allowed_readonly' || cls === 'allowed_skill_exec') return true;
    }
    for (const redir of segmentInputRedirs) {
      const expanded = expandHomeAndVars(redir.value, home, shellVars);
      const cls = classifyWordAsPath(expanded, baseDir);
      if (cls === 'forbidden') return true;
      if (cls === 'allowed_readonly' || cls === 'allowed_skill_exec') anySegmentTouchedAllowedReadOnly = true;
    }

    // Track standalone shell variable assignments (`src='/path/...'`) and declaration builtins (`export src='...'`).
    const recordAssignment = (word: string, persist: boolean): boolean => {
      const m = SHELL_VAR_ASSIGN_RE.exec(word);
      if (!m) return false;
      const varName = m[1]!;
      const expandedVal = expandHomeAndVars(m[2]!, home, shellVars);
      const cls = classifyWordAsPath(expandedVal, baseDir);
      if (cls === 'forbidden') return true;
      if (persist) {
        shellVars.set(varName, expandedVal);
        if (cls === 'allowed_readonly' || cls === 'allowed_skill_exec') {
          allowedReadOnlyVars.add(varName);
          anySegmentTouchedAllowedReadOnly = true;
        } else {
          allowedReadOnlyVars.delete(varName);
        }
      }
      return false;
    };

    let assignEnd = 0;
    while (assignEnd < rawValues.length && SHELL_VAR_ASSIGN_RE.test(rawValues[assignEnd]!)) {
      assignEnd += 1;
    }
    if (assignEnd > 0) {
      const isPureAssignment = assignEnd === rawValues.length;
      for (let i = 0; i < assignEnd; i += 1) {
        if (recordAssignment(rawValues[i]!, isPureAssignment)) return true;
      }
      if (isPureAssignment) {
        segmentWords = [];
        segmentOutputRedirs = [];
        segmentInputRedirs = [];
        pendingRedir = null;
        return false;
      }
    }

    const { bin, args } = unwrapCommand(rawValues);
    const expandedArgs = args.map((arg) => expandHomeAndVars(arg, home, shellVars));

    if (VAR_DECL_BINS.has(bin)) {
      for (const rawArg of args) {
        if (rawArg.startsWith('-')) continue;
        if (SHELL_VAR_ASSIGN_RE.test(rawArg)) {
          if (recordAssignment(rawArg, true)) return true;
        }
      }
      segmentWords = [];
      segmentOutputRedirs = [];
      segmentInputRedirs = [];
      pendingRedir = null;
      return false;
    }

    if (PIPELINE_EXEC_BINS.has(bin)) {
      anySegmentHasPipelineExec = true;
    }

    if (bin === 'cd') {
      const targetArg = expandedArgs.find((arg) => !arg.startsWith('-'));
      const nextDir = !targetArg ? home : resolve(baseDir, targetArg);
      trackedCwd = nextDir;
      const cls = classifyPath(trackedCwd, baseDir);
      if (cls === 'forbidden' || cls === 'allowed_readonly') return true;
    }

    // Nested shell wrappers (`sh -c '...'`, `zsh -lc '...'`): fail closed on depth limit,
    // missing `-c`, or trailing positional arguments (`sh -c 'rm "$1"' _ '<path>'`).
    let verifiedNestedScriptWord: string | undefined;
    if (NESTED_SHELL_BINS.has(bin)) {
      const cIdx = expandedArgs.findIndex((arg) => arg === '-c' || /^-[a-zA-Z]*c$/.test(arg));
      const inner = cIdx >= 0 ? expandedArgs[cIdx + 1] : undefined;
      const hasTrailingPositionals = cIdx >= 0 && cIdx + 2 < expandedArgs.length;
      const touchesDataOrVars =
        depth > 0 ||
        command.includes(dataRoot) ||
        command.includes(realDataRoot) ||
        rawValues.some((w) => w.includes(dataRoot) || w.includes(realDataRoot)) ||
        expandedArgs.some((a) => a.includes(dataRoot) || a.includes(realDataRoot)) ||
        allowedReadOnlyVars.size > 0;
      if (inner !== undefined && !hasTrailingPositionals) {
        if (depth >= MAX_GUARD_DEPTH) {
          if (touchesDataOrVars) return true;
        } else {
          if (
            shellReferencesDataRoot(
              inner,
              dataRoot,
              baseDir,
              ownWorkspacePath,
              allowedDataRootFiles,
              allowedDataRootReadDirs,
              depth + 1,
              shellVars,
              allowedReadOnlyVars,
              options,
            )
          ) {
            return true;
          }
          verifiedNestedScriptWord = args[cIdx + 1];
        }
      } else if (touchesDataOrVars) {
        return true;
      }
    }

    const baseDirClass = classifyPath(baseDir, baseDir);
    let touchedAllowedReadOnly = baseDirClass === 'allowed_readonly';
    let touchedAllowedSkillExec = baseDirClass === 'allowed_skill_exec';
    let touchedOwnWorkspaceInDataRoot = baseDirClass === 'own_workspace';
    let skippedVerifiedScript = false;
    for (const tok of segmentWords) {
      const rawWord = tok.value;
      if (!rawWord) continue;
      if (!skippedVerifiedScript && verifiedNestedScriptWord !== undefined && rawWord === verifiedNestedScriptWord) {
        skippedVerifiedScript = true;
        continue;
      }
      if (TIDEHAND_DB_RE.test(rawWord)) return true;
      if (tok.hasSubstitution) {
        // Substitutions were already recursively inspected above; skip classifying the raw `$(...)` literal itself.
        continue;
      }
      const expanded = expandHomeAndVars(rawWord, home, shellVars);
      const cls = classifyWordAsPath(expanded, baseDir);
      if (cls === 'forbidden') return true;
      if (cls === 'own_workspace') {
        touchedOwnWorkspaceInDataRoot = true;
      }
      if (cls === 'allowed_readonly') {
        touchedAllowedReadOnly = true;
        anySegmentTouchedAllowedReadOnly = true;
      }
      if (cls === 'allowed_skill_exec') {
        touchedAllowedSkillExec = true;
        anySegmentTouchedAllowedReadOnly = true;
      }
    }

    // Block `ln` creating symlinks anywhere inside `dataRoot` (including when `cwd` is inside
    // own_workspace or a managed skill dir, or when command substitution obscures the link target)
    // so relative links cannot pivot into sibling BOT sandboxes, Vault, or host SQLite.
    if (
      bin === 'ln' &&
      (touchedOwnWorkspaceInDataRoot ||
        touchedAllowedReadOnly ||
        touchedAllowedSkillExec ||
        isWithinDir(resolveRealOrParent(baseDir), realDataRoot))
    ) {
      return true;
    }

    if (touchedAllowedReadOnly && !isSafeConsumerForAllowedReadOnly(bin, expandedArgs, baseDir)) {
      return true;
    }
    if (
      touchedAllowedSkillExec &&
      !isSafeConsumerForAllowedSkillExec(bin, rawValues[assignEnd], expandedArgs, baseDir)
    ) {
      return true;
    }

    segmentWords = [];
    segmentOutputRedirs = [];
    segmentInputRedirs = [];
    pendingRedir = null;
    return false;
  };

  for (const tok of tokens) {
    if (tok.kind === 'op') {
      if (isSegmentSeparator(tok.value)) {
        if (flushSegment()) return true;
      } else if (isOutputRedirOp(tok.value)) {
        pendingRedir = 'out';
      } else if (isInputRedirOp(tok.value)) {
        pendingRedir = 'in';
      } else {
        pendingRedir = null;
      }
      continue;
    }
    const wordEntry = { value: tok.value, hasSubstitution: tok.hasSubstitution };
    if (pendingRedir === 'out') {
      segmentOutputRedirs.push(wordEntry);
      pendingRedir = null;
    } else if (pendingRedir === 'in') {
      segmentInputRedirs.push(wordEntry);
      pendingRedir = null;
    } else {
      segmentWords.push(wordEntry);
    }
  }
  if (flushSegment()) return true;

  // Forbid piping or chaining allowlisted dataRoot paths into `xargs`, `eval`, `source`, or `.`.
  if (anySegmentTouchedAllowedReadOnly && anySegmentHasPipelineExec) {
    return true;
  }

  // Substring fallback for unparseable / obfuscated command lines:
  // every raw occurrence of dataRoot / realDataRoot (case-folded on macOS/Windows) must extract
  // to a clean path token that resolves strictly inside ownWorkspacePath or an allowed read-only target.
  const compareCommand = normalizePathForCompare(command);
  const allRawOccurrencesVerified = (rootNeedle: string): boolean => {
    if (!rootNeedle) return true;
    const compareNeedle = normalizePathForCompare(rootNeedle);
    let searchFrom = 0;
    while (searchFrom < compareCommand.length) {
      const idx = compareCommand.indexOf(compareNeedle, searchFrom);
      if (idx < 0) break;
      const candidate = extractRawPathCandidate(command, idx, rootNeedle.length);
      const cls = classifyPath(candidate, cwd);
      if (cls !== 'own_workspace' && cls !== 'allowed_readonly' && cls !== 'allowed_skill_exec') return false;
      searchFrom = idx + rootNeedle.length;
    }
    return true;
  };

  if (!allRawOccurrencesVerified(dataRoot) || (realDataRoot !== dataRoot && !allRawOccurrencesVerified(realDataRoot))) {
    return true;
  }

  const rawAllowedDirVariants = [
    ...rawOwnWorkspaces,
    ...realOwnWorkspaces,
    ...(options?.writableOwnSandboxDirs ?? []),
    ...(realWritableOwnSandboxDirs ?? []),
    ...(allowedDataRootReadDirs ?? []),
    ...(realAllowedReadDirs ?? []),
    ...(options?.allowedSkillExecDirs ?? []),
    ...(realAllowedSkillExecDirs ?? []),
  ].filter((dir): dir is string => typeof dir === 'string' && dir.length > 0 && !isWithinDir(realDataRoot, dir));

  const dataRootBase = basename(realDataRoot);
  if (
    dataRootBase &&
    dataRootBase.length >= 4 &&
    compareCommand.includes(normalizePathForCompare(dataRootBase)) &&
    /\b(?:vault|bots|schedules|attention_requests)\b/i.test(command) &&
    !rawAllowedDirVariants.some((dir) => compareCommand.includes(normalizePathForCompare(dir)))
  ) {
    return true;
  }
  return false;
}
