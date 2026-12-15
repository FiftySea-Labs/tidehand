import { homedir } from 'node:os';
import { basename, isAbsolute, resolve, sep } from 'node:path';
import { isSensitiveCredentialPath, resolveRealOrParent } from './sensitive-paths';
import {
  isInputRedirOp,
  isOutputRedirOp,
  isSegmentSeparator,
  NESTED_SHELL_BINS,
  tokenizeShell,
  unwrapCommand,
} from './shell-guard/parser';

const TIDEHAND_DB_RE = /\b(?:tidehand\.db|workspace\.sqlite|state\.sqlite)(?:-wal|-shm)?\b/i;

const ALWAYS_MUTATING_BINS: ReadonlySet<string> = new Set([
  'rm',
  'rmdir',
  'unlink',
  'shred',
  'mv',
  'chmod',
  'chown',
  'chgrp',
  'chflags',
  'xattr',
  'touch',
  'truncate',
  'mkdir',
  'tee',
  'ln',
  'mkfifo',
  'mknod',
]);

const COPY_STYLE_BINS: ReadonlySet<string> = new Set(['cp', 'install', 'rsync']);

const COPY_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-t',
  '--target-directory',
  '-S',
  '--suffix',
  '-m',
  '-o',
  '-g',
  '--owner',
  '--group',
  '--mode',
]);

const SHELL_VAR_ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;
const FLAG_VALUE_ASSIGN_RE = /^(--?[A-Za-z0-9_-]+)=(.+)$/s;
const DD_OF_RE = /^of=(.+)$/is;

type DataRootPathClass = 'outside' | 'own_workspace' | 'allowed_readonly' | 'forbidden';

function isWithinDir(candidate: string, dirPath: string): boolean {
  const realCandidate = resolveRealOrParent(candidate);
  const realDir = resolveRealOrParent(dirPath);
  if (realCandidate === realDir) return true;
  const prefix = realDir.endsWith(sep) ? realDir : `${realDir}${sep}`;
  return realCandidate.startsWith(prefix);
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

function hasPathPrefixAt(text: string, startIdx: number, prefix: string, allowSubtree: boolean): boolean {
  if (!prefix) return false;
  const normalizedPrefix = prefix.endsWith('/') || prefix.endsWith('\\') ? prefix.slice(0, -1) : prefix;
  if (!normalizedPrefix || !text.startsWith(normalizedPrefix, startIdx)) return false;
  const nextChar = text[startIdx + normalizedPrefix.length];
  if (nextChar === undefined) return true;
  if (allowSubtree && (nextChar === '/' || nextChar === '\\')) return true;
  return /[\s'"`;|&()]/.test(nextChar);
}

function allRawDataRootOccurrencesAllowed(
  command: string,
  rootNeedle: string,
  allowedPrefixes: ReadonlyArray<{ prefix: string; allowSubtree: boolean }>,
): boolean {
  if (!rootNeedle) return true;
  let searchFrom = 0;
  while (searchFrom < command.length) {
    const idx = command.indexOf(rootNeedle, searchFrom);
    if (idx < 0) break;
    const ok = allowedPrefixes.some(({ prefix, allowSubtree }) => hasPathPrefixAt(command, idx, prefix, allowSubtree));
    if (!ok) return false;
    searchFrom = idx + rootNeedle.length;
  }
  return true;
}

/**
 * Token-level check for whether a shell command references TideHand's internal
 * `dataRoot` (including via concatenated quotes, `$HOME`, `cd` chains, variable
 * assignments, or relative `..` traversal) outside the executor's own workspace
 * and explicitly allowed read-only files/directories.
 *
 * Read-only allowlisted targets (`allowedDataRootFiles` / `allowedDataRootReadDirs`)
 * are permitted strictly as read sources (e.g., `cp <src> <workspace-dst>`, `cmp`,
 * `head`, `file`, `ls`); any attempt to mutate, delete, move, `cd` into, or redirect
 * output to an allowlisted `dataRoot` path is still denied.
 */
export function shellReferencesDataRoot(
  command: string,
  dataRoot: string | undefined,
  cwd: string,
  ownWorkspacePath?: string,
  allowedDataRootFiles?: readonly string[],
  allowedDataRootReadDirs?: readonly string[],
  depth = 0,
): boolean {
  if (!command.trim()) return false;
  if (TIDEHAND_DB_RE.test(command)) return true;
  if (!dataRoot) return false;

  const realDataRoot = resolveRealOrParent(dataRoot);
  const realOwnWorkspace = ownWorkspacePath ? resolveRealOrParent(ownWorkspacePath) : undefined;
  const realAllowedFiles =
    allowedDataRootFiles && allowedDataRootFiles.length > 0
      ? new Set(allowedDataRootFiles.filter(Boolean).map((filePath) => resolveRealOrParent(filePath)))
      : undefined;
  const realAllowedReadDirs =
    allowedDataRootReadDirs && allowedDataRootReadDirs.length > 0
      ? allowedDataRootReadDirs.filter(Boolean).map((dirPath) => resolveRealOrParent(dirPath))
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
    if (realAllowedFiles?.has(resolved)) return true;
    if (realAllowedReadDirs?.some((dir) => isWithinDir(resolved, dir))) return true;
    return false;
  };

  const classifyPath = (candidate: string, baseDir: string): DataRootPathClass => {
    const absCandidate = isAbsolute(candidate) ? candidate : resolve(baseDir, candidate);
    const resolved = resolveRealOrParent(absCandidate);
    if (TIDEHAND_DB_RE.test(resolved)) return 'forbidden';
    if (!isWithinDir(resolved, realDataRoot)) return 'outside';
    if (realOwnWorkspace && isWithinDir(resolved, realOwnWorkspace)) return 'own_workspace';
    if (isAllowedReadOnlyPath(resolved)) return 'allowed_readonly';
    return 'forbidden';
  };

  const classifyWordAsPath = (expanded: string, baseDir: string): DataRootPathClass => {
    if (!expanded) return 'outside';
    if (TIDEHAND_DB_RE.test(expanded)) return 'forbidden';

    // Check embedded value in `KEY=VALUE` / `--flag=VALUE` forms first.
    const flagAssign = FLAG_VALUE_ASSIGN_RE.exec(expanded);
    if (flagAssign) {
      return classifyWordAsPath(flagAssign[2]!, baseDir);
    }
    const varAssign = SHELL_VAR_ASSIGN_RE.exec(expanded);
    if (varAssign) {
      return classifyWordAsPath(varAssign[2]!, baseDir);
    }

    const looksLikePath =
      expanded.includes('/') ||
      expanded.includes('\\') ||
      expanded.startsWith('.') ||
      isAbsolute(expanded) ||
      expanded.includes(dataRoot) ||
      expanded.includes(realDataRoot);
    if (!looksLikePath) return 'outside';

    // If the raw token embeds dataRoot inside a non-path payload (e.g. inline code),
    // treat it as forbidden unless the whole token resolves as an allowed path.
    const cls = classifyPath(expanded, baseDir);
    if (cls === 'outside' && (expanded.includes(dataRoot) || expanded.includes(realDataRoot))) {
      return 'forbidden';
    }
    return cls;
  };

  const { tokens } = tokenizeShell(command);
  let trackedCwd = resolve(cwd);
  const shellVars = new Map<string, string>();
  let segmentWords: string[] = [];
  let segmentOutputRedirs: string[] = [];
  let segmentInputRedirs: string[] = [];
  let pendingRedir: 'out' | 'in' | null = null;

  const mutatesAllowedReadOnly = (bin: string, expandedArgs: string[], baseDir: string): boolean => {
    if (!bin) return false;
    const isReadOnlyArg = (arg: string) => classifyWordAsPath(arg, baseDir) === 'allowed_readonly';

    if (ALWAYS_MUTATING_BINS.has(bin)) {
      return expandedArgs.some(isReadOnlyArg);
    }

    if (COPY_STYLE_BINS.has(bin)) {
      if (bin === 'rsync' && expandedArgs.some((arg) => arg === '--remove-source-files')) {
        if (expandedArgs.some(isReadOnlyArg)) return true;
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
        if (!afterDoubleDash && arg.startsWith('-')) {
          if (arg === '-t' || arg === '--target-directory') {
            hasTargetDirFlag = true;
            const targetVal = expandedArgs[i + 1];
            if (targetVal !== undefined) {
              const cls = classifyWordAsPath(targetVal, baseDir);
              if (cls === 'allowed_readonly' || cls === 'forbidden') return true;
              i += 1;
            }
            continue;
          }
          if (arg.startsWith('--target-directory=')) {
            hasTargetDirFlag = true;
            const targetVal = arg.slice('--target-directory='.length);
            const cls = classifyWordAsPath(targetVal, baseDir);
            if (cls === 'allowed_readonly' || cls === 'forbidden') return true;
            continue;
          }
          if (COPY_VALUE_FLAGS.has(arg) && i + 1 < expandedArgs.length) {
            i += 1;
          }
          continue;
        }
        positionals.push(arg);
      }
      if (!hasTargetDirFlag) {
        if (positionals.length < 2) {
          return positionals.some(isReadOnlyArg);
        }
        const dest = positionals[positionals.length - 1]!;
        const destCls = classifyWordAsPath(dest, baseDir);
        if (destCls === 'allowed_readonly' || destCls === 'forbidden') return true;
      }
      return false;
    }

    if (bin === 'dd') {
      return expandedArgs.some((arg) => {
        const m = DD_OF_RE.exec(arg);
        if (!m) return false;
        const cls = classifyWordAsPath(m[1]!, baseDir);
        return cls === 'allowed_readonly' || cls === 'forbidden';
      });
    }

    if (bin === 'sed' || bin === 'perl' || bin === 'ruby') {
      const hasInPlace = expandedArgs.some(
        (arg) =>
          arg === '-i' ||
          arg.startsWith('-i') ||
          arg === '--in-place' ||
          arg.startsWith('--in-place=') ||
          /^-[a-zA-Z]*i[a-zA-Z]*$/.test(arg),
      );
      if (hasInPlace && expandedArgs.some(isReadOnlyArg)) return true;
      return false;
    }

    if (bin === 'unzip' || bin === 'tar' || bin === 'git') {
      for (let i = 0; i < expandedArgs.length; i += 1) {
        const arg = expandedArgs[i]!;
        if (
          (bin === 'unzip' && arg === '-d') ||
          ((bin === 'tar' || bin === 'git') && arg === '-C') ||
          (bin === 'tar' &&
            (arg === '-f' || arg === '--file') &&
            expandedArgs.some(
              (a) => /^-[a-zA-Z]*[cru]/.test(a) || a === '--create' || a === '--append' || a === '--update',
            ))
        ) {
          const nextVal = expandedArgs[i + 1];
          if (nextVal !== undefined) {
            const cls = classifyWordAsPath(nextVal, baseDir);
            if (cls === 'allowed_readonly' || cls === 'forbidden') return true;
          }
        }
      }
      return false;
    }

    return false;
  };

  const flushSegment = (): boolean => {
    if (segmentWords.length === 0 && segmentOutputRedirs.length === 0 && segmentInputRedirs.length === 0) {
      pendingRedir = null;
      return false;
    }

    const baseDir = trackedCwd;

    // Output redirections can NEVER target dataRoot outside ownWorkspacePath (even if allowlisted read-only).
    for (const redirWord of segmentOutputRedirs) {
      const expanded = expandHomeAndVars(redirWord, home, shellVars);
      const cls = classifyWordAsPath(expanded, baseDir);
      if (cls === 'forbidden' || cls === 'allowed_readonly') return true;
    }
    for (const redirWord of segmentInputRedirs) {
      const expanded = expandHomeAndVars(redirWord, home, shellVars);
      const cls = classifyWordAsPath(expanded, baseDir);
      if (cls === 'forbidden') return true;
    }

    // Track standalone shell variable assignments (`src='/path/...'`) and validate RHS immediately.
    let assignEnd = 0;
    while (assignEnd < segmentWords.length && SHELL_VAR_ASSIGN_RE.test(segmentWords[assignEnd]!)) {
      assignEnd += 1;
    }
    if (assignEnd > 0) {
      const isPureAssignment = assignEnd === segmentWords.length;
      for (let i = 0; i < assignEnd; i += 1) {
        const m = SHELL_VAR_ASSIGN_RE.exec(segmentWords[i]!)!;
        const varName = m[1]!;
        const expandedVal = expandHomeAndVars(m[2]!, home, shellVars);
        const cls = classifyWordAsPath(expandedVal, baseDir);
        if (cls === 'forbidden') return true;
        if (isPureAssignment) {
          shellVars.set(varName, expandedVal);
        }
      }
      if (isPureAssignment) {
        segmentWords = [];
        segmentOutputRedirs = [];
        segmentInputRedirs = [];
        pendingRedir = null;
        return false;
      }
    }

    const { bin, args } = unwrapCommand(segmentWords);
    const expandedArgs = args.map((arg) => expandHomeAndVars(arg, home, shellVars));

    if (bin === 'cd') {
      const targetArg = expandedArgs.find((arg) => !arg.startsWith('-'));
      const nextDir = !targetArg ? home : resolve(baseDir, targetArg);
      trackedCwd = nextDir;
      const cls = classifyPath(trackedCwd, baseDir);
      if (cls === 'forbidden' || cls === 'allowed_readonly') return true;
    }

    // Recursively inspect `sh -c '...'` / `zsh -lc '...'` inner scripts against the same guard.
    let verifiedNestedScriptWord: string | undefined;
    if (depth < 3 && NESTED_SHELL_BINS.has(bin)) {
      const cIdx = expandedArgs.findIndex((arg) => arg === '-c' || /^-[a-zA-Z]*c$/.test(arg));
      const inner = cIdx >= 0 ? expandedArgs[cIdx + 1] : undefined;
      if (inner !== undefined) {
        if (
          shellReferencesDataRoot(
            inner,
            dataRoot,
            baseDir,
            ownWorkspacePath,
            allowedDataRootFiles,
            allowedDataRootReadDirs,
            depth + 1,
          )
        ) {
          return true;
        }
        // Only skip the exact verified `-c` script token in the outer loop; other words still undergo checks.
        verifiedNestedScriptWord = args[cIdx + 1];
      }
    }

    let touchedAllowedReadOnly = false;
    let skippedVerifiedScript = false;
    for (const rawWord of segmentWords) {
      if (!rawWord) continue;
      if (!skippedVerifiedScript && verifiedNestedScriptWord !== undefined && rawWord === verifiedNestedScriptWord) {
        skippedVerifiedScript = true;
        continue;
      }
      if (TIDEHAND_DB_RE.test(rawWord)) return true;
      const expanded = expandHomeAndVars(rawWord, home, shellVars);
      const cls = classifyWordAsPath(expanded, baseDir);
      if (cls === 'forbidden') return true;
      if (cls === 'allowed_readonly') touchedAllowedReadOnly = true;
    }

    if (touchedAllowedReadOnly && mutatesAllowedReadOnly(bin, expandedArgs, baseDir)) {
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
    if (pendingRedir === 'out') {
      segmentOutputRedirs.push(tok.value);
      pendingRedir = null;
    } else if (pendingRedir === 'in') {
      segmentInputRedirs.push(tok.value);
      pendingRedir = null;
    } else {
      segmentWords.push(tok.value);
    }
  }
  if (flushSegment()) return true;

  // Substring fallback for unparseable / obfuscated command lines:
  // every raw occurrence of dataRoot / realDataRoot must start with ownWorkspacePath
  // or an explicitly allowed read-only file/directory prefix.
  const allowedSubstringPrefixes: Array<{ prefix: string; allowSubtree: boolean }> = [];
  if (ownWorkspacePath) allowedSubstringPrefixes.push({ prefix: ownWorkspacePath, allowSubtree: true });
  if (realOwnWorkspace && realOwnWorkspace !== ownWorkspacePath) {
    allowedSubstringPrefixes.push({ prefix: realOwnWorkspace, allowSubtree: true });
  }
  for (const file of allowedDataRootFiles ?? []) {
    if (!file) continue;
    allowedSubstringPrefixes.push({ prefix: file, allowSubtree: false });
    const realFile = resolveRealOrParent(file);
    if (realFile !== file) allowedSubstringPrefixes.push({ prefix: realFile, allowSubtree: false });
  }
  for (const dir of allowedDataRootReadDirs ?? []) {
    if (!dir) continue;
    allowedSubstringPrefixes.push({ prefix: dir, allowSubtree: true });
    const realDir = resolveRealOrParent(dir);
    if (realDir !== dir) allowedSubstringPrefixes.push({ prefix: realDir, allowSubtree: true });
  }

  if (
    !allRawDataRootOccurrencesAllowed(command, dataRoot, allowedSubstringPrefixes) ||
    (realDataRoot !== dataRoot && !allRawDataRootOccurrencesAllowed(command, realDataRoot, allowedSubstringPrefixes))
  ) {
    return true;
  }

  const dataRootBase = basename(realDataRoot);
  if (
    dataRootBase &&
    dataRootBase.length >= 4 &&
    command.includes(dataRootBase) &&
    /\b(?:vault|bots|schedules|attention_requests)\b/i.test(command) &&
    (!realOwnWorkspace || !command.includes(realOwnWorkspace))
  ) {
    return true;
  }
  return false;
}
