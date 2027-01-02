import { homedir } from 'node:os';
import { isAbsolute, posix, resolve } from 'node:path';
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
import {
  isSafeReadonlyAwk,
  isSafeReadonlyBinWithArgs,
  isSafeReadonlyGh,
  isSafeReadonlyGit,
  isSafeReadonlySed,
} from './shell-guard/readonly-rules';
import { detectShellNetworkIntent } from './shell-guard/workspace-intent';
import {
  actionSeverity,
  buildVisibleProjectProtectedTargets,
  canAllowInteractiveOwnerProjectMetadataRead,
  collectActiveProjectProtections,
  expandHomeAndVars,
  FLAG_VALUE_ASSIGN_RE,
  hasComplexParamExpansion,
  HOME_DOT_TIDEHAND_RE,
  inspectInlinePayloadAgainstRoots,
  isWithinNormalizedDir,
  matchPathTokenAgainstRoots,
  type ProjectProtectedAction,
  type ProjectProtectedHit,
  type ProjectProtectedTargetKind,
  type ProjectProtectedTargetSummary,
  type ProjectProtectionRoot,
  reasonCodeForHit,
  RELATIVE_DOT_TIDEHAND_RE,
  resolveEffectiveProjectProtections,
  type ResolvedProjectRoot,
  resolveProtectionRoots,
  SHELL_VAR_ASSIGN_RE,
  type ShellProjectProtectionReport,
} from './project-shell-path-matcher';

export {
  buildVisibleProjectProtectedTargets,
  canAllowInteractiveOwnerProjectMetadataRead,
  collectActiveProjectProtections,
  resolveEffectiveProjectProtections,
  type ProjectProtectedAction,
  type ProjectProtectedHit,
  type ProjectProtectedTargetKind,
  type ProjectProtectedTargetSummary,
  type ProjectProtectionRoot,
  type ShellProjectProtectionReport,
};

const MAX_GUARD_DEPTH = 3;
const VAR_DECL_BINS: ReadonlySet<string> = new Set(['export', 'local', 'readonly', 'declare', 'typeset']);
const PIPELINE_EXEC_BINS: ReadonlySet<string> = new Set(['xargs', 'eval', 'source', '.']);
const DELETE_BINS: ReadonlySet<string> = new Set(['rm', 'rmdir', 'shred']);
const COPY_STYLE_BINS: ReadonlySet<string> = new Set(['cp', 'mv', 'ln', 'install', 'rsync', 'tee', 'truncate']);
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
const MUTATING_FS_BINS: ReadonlySet<string> = new Set([
  'touch',
  'mkdir',
  'chmod',
  'chown',
  'chgrp',
  'xattr',
  'chflags',
  'dd',
  'tar',
  'unzip',
]);
const SCRIPT_EVAL_BINS: ReadonlySet<string> = new Set([
  'python',
  'python3',
  'node',
  'bun',
  'deno',
  'perl',
  'ruby',
  'php',
  'pwsh',
  'powershell',
  'eval',
  'sh',
  'bash',
  'zsh',
  'dash',
]);
const WRITE_LONG_FLAG_NAMES: ReadonlySet<string> = new Set([
  '--output',
  '--output-document',
  '--output-file',
  '--directory',
  '--target-directory',
  '--file',
  '--log-file',
  '--dump-header',
  '--cookie-jar',
]);
const ATTACHED_WRITE_SHORT_FLAGS_BY_BIN: Readonly<Record<string, ReadonlySet<string>>> = {
  sort: new Set(['o']),
  base64: new Set(['o']),
  tree: new Set(['o']),
  curl: new Set(['o', 'c', 'D']),
  wget: new Set(['O', 'P']),
  tar: new Set(['C', 'f']),
  unzip: new Set(['d']),
  cp: new Set(['t']),
  mv: new Set(['t']),
  ln: new Set(['t']),
  install: new Set(['t']),
};
const FIND_LEADING_UNARY_FLAGS: ReadonlySet<string> = new Set(['-H', '-L', '-P', '-E', '-X', '-d', '-s', '-x']);
const FIND_OUTPUT_PREDICATES: ReadonlySet<string> = new Set(['-fprint', '-fprint0', '-fls', '-fprintf']);
const FIND_EXEC_PREDICATES: ReadonlySet<string> = new Set(['-exec', '-execdir', '-ok', '-okdir']);
const ENV_VALUE_FLAGS: ReadonlySet<string> = new Set(['-u', '--unset', '-C', '--chdir', '-S', '--split-string']);
const DD_OF_RE = /^of=(.+)$/is;
const DD_IF_RE = /^if=(.+)$/is;

function isSegmentStrictlyReadOnlyBin(bin: string, args: readonly string[]): boolean {
  if (!bin) return false;
  if (isSafeReadonlyBinWithArgs(bin, args)) return true;
  if (bin === 'find') {
    return !args.some(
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
  if (bin === 'sed') return isSafeReadonlySed(args);
  if (bin === 'awk') return isSafeReadonlyAwk(args);
  if (bin === 'gh') return isSafeReadonlyGh(args);
  if (bin === 'git') {
    return isSafeReadonlyGit(args, () => false);
  }
  return false;
}

function normalizeScriptBin(bin: string): string {
  const lower = bin.toLowerCase();
  if (SCRIPT_EVAL_BINS.has(lower)) return lower;
  const ver = /^(python|ruby|perl|php)\d+(?:\.\d+)*$/i.exec(lower);
  return ver?.[1]?.toLowerCase() ?? lower;
}

/**
 * Extracts inline prefix environment assignments from both leading `VAR=val` tokens
 * and `env [flags] VAR=val ... <cmd>` wrappers so downstream nested shells and inline
 * script inspectors can resolve or detect protected paths passed via environment vars.
 */
function collectSegmentPrefixAssignments(
  rawValues: readonly string[],
  home: string,
  baseVars: ReadonlyMap<string, string>,
): { segmentVars: Map<string, string>; assignedValues: string[] } {
  const segmentVars = new Map<string, string>(baseVars);
  const assignedValues: string[] = [];
  let idx = 0;

  while (idx < rawValues.length && SHELL_VAR_ASSIGN_RE.test(rawValues[idx]!)) {
    const m = SHELL_VAR_ASSIGN_RE.exec(rawValues[idx]!)!;
    const val = expandHomeAndVars(m[2]!, home, segmentVars);
    segmentVars.set(m[1]!, val);
    assignedValues.push(val);
    idx += 1;
  }

  if (idx < rawValues.length && posix.basename(rawValues[idx]!) === 'env') {
    idx += 1;
    while (idx < rawValues.length) {
      const tok = rawValues[idx]!;
      if (tok === '--') {
        idx += 1;
        break;
      }
      if (ENV_VALUE_FLAGS.has(tok)) {
        idx += 2;
        continue;
      }
      if (tok.startsWith('-')) {
        idx += 1;
        continue;
      }
      if (SHELL_VAR_ASSIGN_RE.test(tok)) {
        const m = SHELL_VAR_ASSIGN_RE.exec(tok)!;
        const val = expandHomeAndVars(m[2]!, home, segmentVars);
        segmentVars.set(m[1]!, val);
        assignedValues.push(val);
        idx += 1;
        continue;
      }
      break;
    }
  }

  return { segmentVars, assignedValues };
}

function extractFlagAttachedPath(
  bin: string,
  rawArg: string,
  expandedArg: string,
  defaultAction: ProjectProtectedAction,
): { rawVal: string; expandedVal: string; action: ProjectProtectedAction } | undefined {
  const eqMatch = FLAG_VALUE_ASSIGN_RE.exec(expandedArg);
  if (eqMatch) {
    const flagName = eqMatch[1]!.toLowerCase();
    const rawEq = FLAG_VALUE_ASSIGN_RE.exec(rawArg);
    const isWriteFlag = WRITE_LONG_FLAG_NAMES.has(flagName);
    return {
      rawVal: rawEq ? rawEq[2]! : eqMatch[2]!,
      expandedVal: eqMatch[2]!,
      action: isWriteFlag ? 'write' : defaultAction,
    };
  }
  const shortFlags = ATTACHED_WRITE_SHORT_FLAGS_BY_BIN[bin];
  if (shortFlags && rawArg.startsWith('-') && !rawArg.startsWith('--') && rawArg.length > 2) {
    const flagChar = rawArg[1]!;
    if (shortFlags.has(flagChar)) {
      return {
        rawVal: rawArg.slice(2),
        expandedVal: expandedArg.startsWith(`-${flagChar}`) ? expandedArg.slice(2) : expandedArg,
        action: 'write',
      };
    }
  }
  return undefined;
}

function extractCopyStyleTargets(
  bin: string,
  args: readonly string[],
): {
  sources: string[];
  destinations: string[];
} {
  const destinations: string[] = [];
  const positionals: string[] = [];
  let afterDoubleDash = false;
  let hasTargetDirFlag = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (!afterDoubleDash && arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith('-') && arg.length > 1) {
      if (bin === 'cp' || bin === 'mv' || bin === 'ln' || bin === 'install') {
        if (arg === '-t' || arg === '--target-directory') {
          hasTargetDirFlag = true;
          const next = args[i + 1];
          if (next) {
            destinations.push(next);
            i += 1;
          }
          continue;
        }
        if (arg.startsWith('--target-directory=')) {
          hasTargetDirFlag = true;
          const val = arg.slice('--target-directory='.length);
          if (val) destinations.push(val);
          continue;
        }
        if (/^-[A-Za-z]*t$/.test(arg)) {
          hasTargetDirFlag = true;
          const next = args[i + 1];
          if (next) {
            destinations.push(next);
            i += 1;
          }
          continue;
        }
        if (arg.startsWith('-t') && arg.length > 2) {
          hasTargetDirFlag = true;
          destinations.push(arg.slice(2));
          continue;
        }
      }
      if (COPY_VALUE_FLAGS.has(arg) && i + 1 < args.length) {
        i += 1;
      }
      continue;
    }
    positionals.push(arg);
  }

  if (bin === 'tee' || bin === 'truncate') {
    return { sources: [], destinations: positionals };
  }
  if (hasTargetDirFlag) {
    return { sources: positionals, destinations };
  }
  if (positionals.length >= 2) {
    return {
      sources: positionals.slice(0, -1),
      destinations: [positionals[positionals.length - 1]!],
    };
  }
  return { sources: [], destinations: positionals };
}

/**
 * Inspects a POSIX shell command against canonical active project protection roots
 * (`<projectRoot>/.tidehand/**` and `<projectRoot>/<immutableDir>/**`) with `cd`/variable
 * tracking, realpath symlink resolution, multi-segment glob matching, `find`/`<<<`/heredoc
 * inspection, and per-segment action classification (`read`, `write`, `delete`, `unverified`).
 *
 * Paths outside all registered project roots (such as `~/.tidehand` or `/tmp/sources`)
 * never produce false-positive project protection hits.
 */
export function inspectShellProjectProtection(
  command: string,
  cwd: string | undefined,
  projectProtections?: readonly ProjectProtectionRoot[],
  options?: { workspaceRoot?: string },
  depth = 0,
  inheritedVars?: ReadonlyMap<string, string>,
): ShellProjectProtectionReport {
  const empty: ShellProjectProtectionReport = {
    hits: [],
    hasMutationOrUnverified: false,
    hasMetadataReadOnly: false,
    hasImmutableReadOnly: false,
    mutationReasonCodes: [],
    readReasonCodes: [],
  };
  if (!command.trim()) return empty;

  const fallbackRoot = cwd ?? options?.workspaceRoot;
  const roots = resolveProtectionRoots(projectProtections, fallbackRoot);
  if (roots.length === 0) return empty;

  const home = homedir();
  const baseCwd = resolve(cwd ?? options?.workspaceRoot ?? process.cwd());
  const hitMap = new Map<string, ProjectProtectedHit>();

  const recordHit = (hit: ProjectProtectedHit) => {
    const key = `${normalizePathForCompare(hit.projectRoot)}::${hit.kind}::${hit.relPath.toLowerCase()}`;
    const existing = hitMap.get(key);
    if (!existing || actionSeverity(hit.action) > actionSeverity(existing.action)) {
      hitMap.set(key, hit);
    }
  };

  const matchPath = (
    rawToken: string,
    expandedToken: string,
    baseDir: string,
    action: ProjectProtectedAction,
    opts?: { checkAncestorDeletion?: boolean; allowGlobMatch?: boolean },
  ) =>
    matchPathTokenAgainstRoots({
      rawToken,
      expandedToken,
      baseDir,
      action,
      roots,
      recordHit,
      checkAncestorDeletion: opts?.checkAncestorDeletion,
      allowGlobMatch: opts?.allowGlobMatch,
    });

  const findEnclosingProjectRoots = (dirPath: string): ResolvedProjectRoot[] => {
    const compareDir = normalizePathForCompare(resolveRealOrParent(dirPath));
    return roots.filter((r) => !r.implicitRelativeOnly && isWithinNormalizedDir(compareDir, r.compareRealRoot));
  };

  const inspectInlinePayload = (payload: string, baseDir: string) =>
    inspectInlinePayloadAgainstRoots({ payload, baseDir, roots, recordHit });

  const topSubs = extractEmbeddedSubstitutions(command);
  const { tokens } = tokenizeShell(command);
  let trackedCwd = baseCwd;
  const shellVars = new Map<string, string>(inheritedVars);
  const parsedSegments: Array<{
    bin: string;
    args: string[];
    rawWords: string[];
    inputRedirections: string[];
    outputRedirections: string[];
    hasSubstitution: boolean;
    hasHeredoc: boolean;
  }> = [];

  let segmentWords: Array<{ value: string; hasSubstitution: boolean }> = [];
  let segmentOutputRedirs: Array<{ value: string; hasSubstitution: boolean }> = [];
  let segmentInputRedirs: Array<{ value: string; hasSubstitution: boolean }> = [];
  let segmentHereStrings: string[] = [];
  let pendingRedir: 'out' | 'in' | null = null;
  let segmentHasHeredoc = false;
  let segmentReceivesPipe = false;
  let anyPipelineExec = false;
  let anyNonNullOutputRedir = false;

  const mergeReport = (child: ShellProjectProtectionReport) => {
    for (const hit of child.hits) recordHit(hit);
  };

  const inspectWordSubstitutions = (rawWord: string, baseDir: string, activeVars: ReadonlyMap<string, string>) => {
    const subs = extractEmbeddedSubstitutions(rawWord);
    if (subs.unclosed) {
      for (const root of findEnclosingProjectRoots(baseDir)) {
        if (RELATIVE_DOT_TIDEHAND_RE.test(rawWord.replace(HOME_DOT_TIDEHAND_RE, '__HOME__'))) {
          recordHit({
            kind: 'project_metadata',
            action: 'unverified',
            projectRoot: root.realRoot,
            projectId: root.projectId,
            projectName: root.projectName,
            relPath: '.tidehand',
          });
        }
      }
    }
    for (const sub of subs.substitutions) {
      if (depth >= MAX_GUARD_DEPTH) {
        inspectInlinePayload(sub, baseDir);
        continue;
      }
      mergeReport(inspectShellProjectProtection(sub, baseDir, projectProtections, options, depth + 1, activeVars));
    }
  };

  const inspectFindSegment = (
    rawArgs: readonly string[],
    expandedArgs: readonly string[],
    baseDir: string,
    binOnlyReadsOperands: boolean,
    activeVars: ReadonlyMap<string, string>,
  ) => {
    const hasDelete = expandedArgs.includes('-delete');
    const execIdx = expandedArgs.findIndex((a) => FIND_EXEC_PREDICATES.has(a));
    const execBin = execIdx >= 0 ? (expandedArgs[execIdx + 1] ?? '') : '';
    const isDeleteFind = hasDelete || DELETE_BINS.has(posix.basename(execBin));
    const findAction: ProjectProtectedAction = binOnlyReadsOperands ? 'read' : isDeleteFind ? 'delete' : 'unverified';

    const findRoots: Array<{ raw: string; expanded: string }> = [];
    let i = 0;
    while (i < expandedArgs.length) {
      const arg = expandedArgs[i]!;
      if (arg === '--') {
        i += 1;
        break;
      }
      if (FIND_LEADING_UNARY_FLAGS.has(arg)) {
        i += 1;
        continue;
      }
      if (arg === '-f' && i + 1 < expandedArgs.length) {
        findRoots.push({ raw: rawArgs[i + 1]!, expanded: expandedArgs[i + 1]! });
        i += 2;
        continue;
      }
      break;
    }
    while (i < expandedArgs.length) {
      const arg = expandedArgs[i]!;
      if (arg.startsWith('-') || arg === '!' || arg === '(' || arg === ')') break;
      findRoots.push({ raw: rawArgs[i]!, expanded: arg });
      i += 1;
    }
    if (findRoots.length === 0) {
      findRoots.push({ raw: '.', expanded: '.' });
    }
    for (const entry of findRoots) {
      matchPath(entry.raw, entry.expanded, baseDir, findAction, {
        checkAncestorDeletion: isDeleteFind,
        allowGlobMatch: !binOnlyReadsOperands,
      });
    }

    // Scan predicate tail for file-writing predicates (`-fprint`, `-fprintf`, `-fprint0`, `-fls`)
    // and subcommands (`-exec`, `-execdir`, `-ok`, `-okdir`).
    while (i < expandedArgs.length) {
      const arg = expandedArgs[i]!;
      if (FIND_OUTPUT_PREDICATES.has(arg) && i + 1 < expandedArgs.length) {
        matchPath(rawArgs[i + 1]!, expandedArgs[i + 1]!, baseDir, 'write', { allowGlobMatch: true });
        i += arg === '-fprintf' ? 3 : 2;
        continue;
      }
      if (FIND_EXEC_PREDICATES.has(arg)) {
        const subTokens: string[] = [];
        let j = i + 1;
        while (j < expandedArgs.length && expandedArgs[j] !== ';' && expandedArgs[j] !== '+') {
          const tok = expandedArgs[j]!;
          subTokens.push(tok === '{}' ? findRoots[0]!.expanded : tok);
          j += 1;
        }
        if (subTokens.length > 0) {
          const subCmd = subTokens
            .map((t) => (/[\s"'$`\\;|&()<>]/.test(t) ? `'${t.replace(/'/g, "'\\''")}'` : t))
            .join(' ');
          if (depth >= MAX_GUARD_DEPTH) {
            inspectInlinePayload(subCmd, baseDir);
          } else {
            mergeReport(
              inspectShellProjectProtection(subCmd, baseDir, projectProtections, options, depth + 1, activeVars),
            );
          }
        }
        i = j + 1;
        continue;
      }
      i += 1;
    }
  };

  const resetSegment = (nextReceivesPipe: boolean) => {
    segmentWords = [];
    segmentOutputRedirs = [];
    segmentInputRedirs = [];
    segmentHereStrings = [];
    pendingRedir = null;
    segmentHasHeredoc = false;
    segmentReceivesPipe = nextReceivesPipe;
  };

  const flushSegment = (nextReceivesPipe = false) => {
    if (
      segmentWords.length === 0 &&
      segmentOutputRedirs.length === 0 &&
      segmentInputRedirs.length === 0 &&
      segmentHereStrings.length === 0
    ) {
      resetSegment(nextReceivesPipe);
      return;
    }

    const baseDir = trackedCwd;
    const rawValues = segmentWords.map((w) => w.value);
    const hasSub =
      segmentWords.some((w) => w.hasSubstitution) ||
      segmentOutputRedirs.some((w) => w.hasSubstitution) ||
      segmentInputRedirs.some((w) => w.hasSubstitution);

    // Pure assignment segment (`P=.tidehand/project.json`): persist to outer `shellVars`.
    let assignEnd = 0;
    while (assignEnd < rawValues.length && SHELL_VAR_ASSIGN_RE.test(rawValues[assignEnd]!)) {
      assignEnd += 1;
    }
    const { segmentVars, assignedValues } = collectSegmentPrefixAssignments(rawValues, home, shellVars);
    const isPureAssignment = assignEnd > 0 && assignEnd === rawValues.length;

    for (const tok of [...segmentWords, ...segmentOutputRedirs, ...segmentInputRedirs]) {
      if (tok.hasSubstitution) inspectWordSubstitutions(tok.value, baseDir, segmentVars);
    }

    // Check output redirections (always `write` except `/dev/null`).
    for (const out of segmentOutputRedirs) {
      const expanded = expandHomeAndVars(out.value, home, segmentVars);
      if (expanded !== '/dev/null' && expanded !== '/dev/stdout' && expanded !== '/dev/stderr') {
        anyNonNullOutputRedir = true;
      }
      matchPath(out.value, expanded, baseDir, 'write', { allowGlobMatch: true });
    }

    if (isPureAssignment) {
      for (let i = 0; i < assignEnd; i += 1) {
        const m = SHELL_VAR_ASSIGN_RE.exec(rawValues[i]!)!;
        shellVars.set(m[1]!, expandHomeAndVars(m[2]!, home, shellVars));
      }
      resetSegment(nextReceivesPipe);
      return;
    }

    const { bin, args } = unwrapCommand(rawValues);
    const expandedArgs = args.map((arg) => expandHomeAndVars(arg, home, segmentVars));
    parsedSegments.push({
      bin,
      args: expandedArgs,
      rawWords: rawValues,
      inputRedirections: segmentInputRedirs.map((r) => expandHomeAndVars(r.value, home, segmentVars)),
      outputRedirections: segmentOutputRedirs.map((r) => expandHomeAndVars(r.value, home, segmentVars)),
      hasSubstitution: hasSub,
      hasHeredoc: segmentHasHeredoc,
    });

    if (VAR_DECL_BINS.has(bin)) {
      for (const rawArg of args) {
        if (!rawArg.startsWith('-') && SHELL_VAR_ASSIGN_RE.test(rawArg)) {
          const m = SHELL_VAR_ASSIGN_RE.exec(rawArg)!;
          shellVars.set(m[1]!, expandHomeAndVars(m[2]!, home, shellVars));
        }
      }
      resetSegment(nextReceivesPipe);
      return;
    }

    if (PIPELINE_EXEC_BINS.has(bin)) {
      anyPipelineExec = true;
    }

    const binOnlyReadsOperands =
      !hasSub &&
      !segmentHasHeredoc &&
      segmentHereStrings.length === 0 &&
      !segmentWords.some((w) => hasComplexParamExpansion(w.value)) &&
      isSegmentStrictlyReadOnlyBin(bin, expandedArgs);

    for (const inp of segmentInputRedirs) {
      const expanded = expandHomeAndVars(inp.value, home, segmentVars);
      matchPath(inp.value, expanded, baseDir, binOnlyReadsOperands ? 'read' : 'unverified');
    }

    if (bin === 'cd') {
      const targetArg = expandedArgs.find((a) => !a.startsWith('-'));
      trackedCwd = !targetArg ? home : isAbsolute(targetArg) ? resolve(targetArg) : resolve(baseDir, targetArg);
      resetSegment(nextReceivesPipe);
      return;
    }

    const normScriptBin = normalizeScriptBin(bin);
    const isNestedShell = NESTED_SHELL_BINS.has(bin);
    const isScriptOrShell = isNestedShell || SCRIPT_EVAL_BINS.has(normScriptBin);

    // Inspect prefix env assignment values passed into nested shells / scripting interpreters
    // (catches `P=.tidehand/project.json python3 -c "open(os.environ['P'],'w')..."`).
    if (isScriptOrShell && assignedValues.length > 0) {
      for (const val of assignedValues) {
        matchPath(val, val, baseDir, 'unverified', { allowGlobMatch: true });
      }
    }

    // Recurse into nested `sh -c` / `bash -c` payloads using `segmentVars`.
    if (isNestedShell) {
      const cIdx = expandedArgs.findIndex((a) => a === '-c' || /^-[a-zA-Z]*c$/.test(a));
      const inner = cIdx >= 0 ? expandedArgs[cIdx + 1] : undefined;
      if (inner !== undefined) {
        if (depth >= MAX_GUARD_DEPTH) {
          inspectInlinePayload(inner, baseDir);
        } else {
          mergeReport(
            inspectShellProjectProtection(inner, baseDir, projectProtections, options, depth + 1, segmentVars),
          );
        }
      }
    }

    // Inspect here-string (`<<<`) payloads on nested shells and scripting interpreters.
    for (const rawHere of segmentHereStrings) {
      const expandedHere = expandHomeAndVars(rawHere, home, segmentVars);
      if (isNestedShell) {
        if (depth >= MAX_GUARD_DEPTH) {
          inspectInlinePayload(expandedHere, baseDir);
        } else {
          mergeReport(
            inspectShellProjectProtection(expandedHere, baseDir, projectProtections, options, depth + 1, segmentVars),
          );
        }
      }
      if (isScriptOrShell) {
        inspectInlinePayload(expandedHere, baseDir);
      }
    }

    // Inspect inline script/eval payloads, heredocs (`<< EOF`), and piped shell/interpreter invocations (`echo ... | sh`).
    if (isScriptOrShell) {
      if (expandedArgs.length > 0) {
        inspectInlinePayload(expandedArgs.join(' '), baseDir);
      }
      if (segmentHasHeredoc || segmentReceivesPipe) {
        inspectInlinePayload(command, baseDir);
      }
    }

    // Record segment action on `baseDir` if CWD itself is inside a protected project directory.
    matchPath(
      baseDir,
      baseDir,
      baseDir,
      binOnlyReadsOperands
        ? 'read'
        : DELETE_BINS.has(bin)
          ? 'delete'
          : MUTATING_FS_BINS.has(bin)
            ? 'write'
            : 'unverified',
    );

    if (DELETE_BINS.has(bin)) {
      let afterDoubleDash = false;
      for (let i = 0; i < args.length; i += 1) {
        const raw = args[i]!;
        if (!afterDoubleDash && raw === '--') {
          afterDoubleDash = true;
          continue;
        }
        if (!afterDoubleDash && raw.startsWith('-')) continue;
        matchPath(raw, expandedArgs[i]!, baseDir, 'delete', {
          checkAncestorDeletion: true,
          allowGlobMatch: true,
        });
      }
    } else if (COPY_STYLE_BINS.has(bin)) {
      const { sources, destinations } = extractCopyStyleTargets(bin, expandedArgs);
      const removesSource =
        bin === 'mv' || (bin === 'rsync' && expandedArgs.some((a) => a === '--remove-source-files'));
      const sourceAction: ProjectProtectedAction = bin === 'ln' ? 'write' : removesSource ? 'delete' : 'read';
      for (const src of sources) {
        matchPath(src, src, baseDir, sourceAction, {
          checkAncestorDeletion: removesSource,
          allowGlobMatch: removesSource || bin === 'ln',
        });
      }
      for (const dest of destinations) {
        matchPath(dest, dest, baseDir, 'write', { allowGlobMatch: true });
      }
    } else if (bin === 'dd') {
      for (const arg of expandedArgs) {
        const ofMatch = DD_OF_RE.exec(arg);
        if (ofMatch?.[1]) {
          matchPath(ofMatch[1], ofMatch[1], baseDir, 'write', { allowGlobMatch: true });
          continue;
        }
        const ifMatch = DD_IF_RE.exec(arg);
        if (ifMatch?.[1]) {
          matchPath(ifMatch[1], ifMatch[1], baseDir, 'read');
        }
      }
    } else if (bin === 'find') {
      inspectFindSegment(args, expandedArgs, baseDir, binOnlyReadsOperands, segmentVars);
    } else if (bin === 'sed' && !binOnlyReadsOperands) {
      let afterDoubleDash = false;
      for (let i = 0; i < args.length; i += 1) {
        const raw = args[i]!;
        if (!afterDoubleDash && raw === '--') {
          afterDoubleDash = true;
          continue;
        }
        if (!afterDoubleDash && raw.startsWith('-')) {
          const attached = extractFlagAttachedPath(bin, raw, expandedArgs[i]!, 'write');
          if (attached)
            matchPath(attached.rawVal, attached.expandedVal, baseDir, attached.action, { allowGlobMatch: true });
          continue;
        }
        matchPath(raw, expandedArgs[i]!, baseDir, 'write', { allowGlobMatch: true });
      }
    } else {
      const defaultAction: ProjectProtectedAction = binOnlyReadsOperands
        ? 'read'
        : MUTATING_FS_BINS.has(bin)
          ? 'write'
          : 'unverified';
      let afterDoubleDash = false;
      for (let i = 0; i < args.length; i += 1) {
        const raw = args[i]!;
        if (!afterDoubleDash && raw === '--') {
          afterDoubleDash = true;
          continue;
        }
        if (!afterDoubleDash && raw.startsWith('-')) {
          const attached = extractFlagAttachedPath(bin, raw, expandedArgs[i]!, defaultAction);
          if (attached) {
            matchPath(attached.rawVal, attached.expandedVal, baseDir, attached.action, {
              allowGlobMatch: attached.action !== 'read',
            });
          }
          continue;
        }
        matchPath(raw, expandedArgs[i]!, baseDir, defaultAction, {
          allowGlobMatch: !binOnlyReadsOperands,
        });
      }
    }

    resetSegment(nextReceivesPipe);
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok.kind === 'op') {
      if (isSegmentSeparator(tok.value)) {
        flushSegment(tok.value === '|');
      } else if (tok.value === '<<<') {
        const target = tokens[i + 1];
        if (target?.kind === 'word') {
          segmentHereStrings.push(target.value);
          if (target.hasSubstitution) inspectWordSubstitutions(target.value, trackedCwd, shellVars);
          i += 1;
        }
      } else if (tok.value === '<<' || tok.value === '<<-') {
        segmentHasHeredoc = true;
        if (tokens[i + 1]?.kind === 'word') i += 1;
      } else if (isOutputRedirOp(tok.value)) {
        pendingRedir = 'out';
      } else if (isInputRedirOp(tok.value)) {
        pendingRedir = 'in';
      } else {
        pendingRedir = null;
      }
      continue;
    }
    const entry = { value: tok.value, hasSubstitution: tok.hasSubstitution };
    if (pendingRedir === 'out') {
      segmentOutputRedirs.push(entry);
      pendingRedir = null;
    } else if (pendingRedir === 'in') {
      segmentInputRedirs.push(entry);
      pendingRedir = null;
    } else {
      segmentWords.push(entry);
    }
  }
  flushSegment(false);

  // If the command reads `.tidehand/**` while ALSO having network intent, pipeline exec (`xargs`/`eval`),
  // output redirection to another file, or unclosed substitutions, escalate metadata reads to `unverified`
  // so exfiltration or indirect mutation of `.tidehand/**` always requires explicit approval.
  const hasNetworkIntent = detectShellNetworkIntent(parsedSegments);
  if (hasNetworkIntent || anyPipelineExec || anyNonNullOutputRedir || topSubs.unclosed) {
    for (const [key, hit] of [...hitMap.entries()]) {
      if (hit.kind !== 'immutable_dir' && hit.action === 'read') {
        hitMap.set(key, { ...hit, action: 'unverified' });
      }
    }
  }

  const hits = [...hitMap.values()];
  const mutationReasonSet = new Set<string>();
  const readReasonSet = new Set<string>();
  let hasMutationOrUnverified = false;
  let hasMetadataReadOnly = false;
  let hasImmutableReadOnly = false;

  for (const hit of hits) {
    const mapped = reasonCodeForHit(hit);
    if (hit.action === 'read') {
      if (hit.kind === 'immutable_dir') {
        hasImmutableReadOnly = true;
      } else {
        hasMetadataReadOnly = true;
      }
      if (mapped.read) readReasonSet.add(mapped.read);
    } else {
      hasMutationOrUnverified = true;
      if (mapped.mutation) mutationReasonSet.add(mapped.mutation);
    }
  }

  return {
    hits,
    hasMutationOrUnverified,
    hasMetadataReadOnly,
    hasImmutableReadOnly,
    mutationReasonCodes: [...mutationReasonSet],
    readReasonCodes: [...readReasonSet],
  };
}
