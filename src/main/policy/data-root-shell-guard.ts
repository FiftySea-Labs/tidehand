import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, resolve, sep } from 'node:path';
import { isSegmentSeparator, tokenizeShell } from './shell-guard/parser';

const TIDEHAND_DB_RE = /\b(?:tidehand\.db|state\.sqlite)(?:-wal|-shm)?\b/i;

function resolveRealOrParent(targetPath: string): string {
  const abs = resolve(targetPath);
  try {
    return realpathSync(abs);
  } catch {
    const parent = dirname(abs);
    if (parent && parent !== abs) {
      try {
        return resolve(realpathSync(parent), basename(abs));
      } catch {
        return abs;
      }
    }
    return abs;
  }
}

function isWithinDir(candidate: string, dirPath: string): boolean {
  const realCandidate = resolveRealOrParent(candidate);
  const realDir = resolveRealOrParent(dirPath);
  if (realCandidate === realDir) return true;
  const prefix = realDir.endsWith(sep) ? realDir : `${realDir}${sep}`;
  return realCandidate.startsWith(prefix);
}

function expandHomeToken(token: string, home: string): string {
  if (token === '~' || token === '$HOME' || token === '$' + '{HOME}') return home;
  if (token.startsWith('~/')) return resolve(home, token.slice(2));
  return token.replace(/\$\{HOME\}|\$HOME(?=$|[\\/])/g, home);
}

/**
 * Token-level check for whether a shell command references TideHand's internal
 * `dataRoot` (including via concatenated quotes, `$HOME`, `cd` chains, or relative
 * `..` traversal) outside the executor's own workspace and explicitly allowed
 * run attachment files.
 */
export function shellReferencesDataRoot(
  command: string,
  dataRoot: string | undefined,
  cwd: string,
  ownWorkspacePath?: string,
  allowedDataRootFiles?: readonly string[],
): boolean {
  if (!command.trim()) return false;
  if (TIDEHAND_DB_RE.test(command)) return true;
  if (!dataRoot) return false;

  const realDataRoot = resolveRealOrParent(dataRoot);
  const realOwnWorkspace = ownWorkspacePath ? resolveRealOrParent(ownWorkspacePath) : undefined;
  const realAllowedFiles =
    allowedDataRootFiles && allowedDataRootFiles.length > 0
      ? new Set(allowedDataRootFiles.map((filePath) => resolveRealOrParent(filePath)))
      : undefined;
  const home = homedir();

  const matchesDataRootOutsideOwn = (candidate: string): boolean => {
    const resolved = resolveRealOrParent(candidate);
    if (!isWithinDir(resolved, realDataRoot)) return false;
    if (realOwnWorkspace && isWithinDir(resolved, realOwnWorkspace)) return false;
    if (realAllowedFiles?.has(resolved)) return false;
    return true;
  };

  const { tokens } = tokenizeShell(command);
  let trackedCwd = resolve(cwd);
  let segmentWords: string[] = [];

  const flushSegment = (): boolean => {
    if (segmentWords.length === 0) return false;
    const [cmdWord, ...rest] = segmentWords;
    if (cmdWord === 'cd') {
      const targetArg = rest.find((arg) => !arg.startsWith('-'));
      const nextDir = !targetArg ? home : resolve(trackedCwd, expandHomeToken(targetArg, home));
      trackedCwd = nextDir;
      if (matchesDataRootOutsideOwn(trackedCwd)) return true;
    }
    for (const rawWord of segmentWords) {
      if (!rawWord) continue;
      if (TIDEHAND_DB_RE.test(rawWord)) return true;
      const expanded = expandHomeToken(rawWord, home);
      if (expanded.includes(dataRoot) || expanded.includes(realDataRoot)) {
        const isAllowedFileToken =
          Boolean(realAllowedFiles) &&
          (realAllowedFiles!.has(resolveRealOrParent(expanded)) ||
            allowedDataRootFiles!.some((allowed) => expanded === allowed));
        const isOwnWsToken =
          Boolean(realOwnWorkspace) &&
          (expanded.includes(realOwnWorkspace!) || (ownWorkspacePath ? expanded.includes(ownWorkspacePath) : false));
        if (!isOwnWsToken && !isAllowedFileToken) {
          return true;
        }
      }
      if (expanded.includes('/') || expanded.includes('\\') || expanded.startsWith('.') || isAbsolute(expanded)) {
        const candidatePath = isAbsolute(expanded) ? expanded : resolve(trackedCwd, expanded);
        if (matchesDataRootOutsideOwn(candidatePath)) return true;
      }
    }
    segmentWords = [];
    return false;
  };

  for (const tok of tokens) {
    if (tok.kind === 'op') {
      if (isSegmentSeparator(tok.value)) {
        if (flushSegment()) return true;
      }
      continue;
    }
    segmentWords.push(tok.value);
  }
  if (flushSegment()) return true;

  // Substring fallback for unparseable / obfuscated command lines.
  const rawMatchesDataRoot = command.includes(dataRoot) || command.includes(realDataRoot);
  if (rawMatchesDataRoot) {
    const onlyOwnWorkspace =
      Boolean(realOwnWorkspace) &&
      (command.includes(realOwnWorkspace!) || (ownWorkspacePath ? command.includes(ownWorkspacePath) : false));
    const onlyAllowedAttachment =
      Boolean(allowedDataRootFiles?.length) && allowedDataRootFiles!.some((allowed) => command.includes(allowed));
    if (!onlyOwnWorkspace && !onlyAllowedAttachment) return true;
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
