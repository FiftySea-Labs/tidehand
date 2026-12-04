import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

export const MACOS_SANDBOX_EXEC = '/usr/bin/sandbox-exec';

export function resolveSandboxTempDir(): string {
  const dir = join(tmpdir(), 'tidehand-shell-tmp');
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    // Ignore if already exists or cannot be created on read-only FS.
  }
  return dir;
}

export interface ProcessSandboxOptions {
  workspacePath: string;
  extraWritableRoots?: readonly string[];
  extraReadFilePaths?: readonly string[];
  allowNetwork?: boolean;
  dataRoot?: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
  sandboxExecPath?: string;
}

export interface SandboxedSpawnPlan {
  command: string;
  args: string[];
  sandboxed: boolean;
  engine: 'macos-seatbelt' | 'none';
  profile?: string;
}

const SENSITIVE_HOME_DIRS = ['.ssh', '.aws', '.gnupg', '.kube', '.claude', '.codex', 'Library/Keychains'] as const;

const SENSITIVE_HOME_FILES = ['.npmrc', '.pypirc', '.netrc', '.git-credentials', '.docker/config.json'] as const;

const PROTECTED_WORKSPACE_REL_PATHS = ['.git/hooks', '.git/config', '.env'] as const;

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function resolveExisting(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    const parent = dirname(target);
    return parent === target ? target : join(resolveExisting(parent), basename(target));
  }
}

function expandPathVariants(target: string): string[] {
  const abs = resolve(target);
  return unique([abs, resolveExisting(abs)]);
}

function isPathInside(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function ancestorDirsBetween(outer: string, inner: string): string[] {
  const resolvedOuter = resolve(outer);
  const resolvedInner = resolve(inner);
  if (!isPathInside(resolvedOuter, resolvedInner) || resolvedOuter === resolvedInner) return [];
  const ancestors: string[] = [];
  let cursor = dirname(resolvedInner);
  while (cursor !== resolvedOuter && isPathInside(resolvedOuter, cursor)) {
    ancestors.push(cursor);
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  ancestors.push(resolvedOuter);
  return ancestors;
}

function sbplString(value: string): string {
  return JSON.stringify(value);
}

/**
 * Generates a macOS Seatbelt (SBPL) process-confinement profile
 * hardened with credential-read denial and
 * default-off network access for controlled shell runs.
 */
export function buildMacosSeatbeltProfile(options: ProcessSandboxOptions): string {
  const home = options.homeDir ?? homedir();
  const sandboxTmp = resolveSandboxTempDir();
  const writableCandidates = [options.workspacePath, ...(options.extraWritableRoots ?? []), sandboxTmp];
  const writableReal = unique(writableCandidates.flatMap(expandPathVariants));
  const allowedWriteSubpaths = writableReal.map((p) => `(subpath ${sbplString(p)})`).join(' ');

  const protectedWorkspacePaths = unique(
    expandPathVariants(options.workspacePath).flatMap((root) =>
      PROTECTED_WORKSPACE_REL_PATHS.map((rel) => join(root, rel)),
    ),
  );
  const deniedWriteExprs = protectedWorkspacePaths
    .map((p) => `(literal ${sbplString(p)}) (subpath ${sbplString(p)})`)
    .join(' ');

  // Always deny reading `dataRoot` (including host SQLite, Vault, flow-runs, and sibling BOT workspaces).
  // When the active workspace itself lives inside `dataRoot` (e.g. default `<dataRoot>/bots/<botId>`),
  // carve out read access strictly for the current workspace subpath and traversal metadata for its
  // ancestor directories after the broad `deny file-read*` rule (SBPL last-match wins).
  const dataRootReal = options.dataRoot ? resolveExisting(resolve(options.dataRoot)) : undefined;
  const deniedReadDirs = unique([
    ...SENSITIVE_HOME_DIRS.flatMap((rel) => expandPathVariants(join(home, rel))),
    ...(options.dataRoot ? expandPathVariants(options.dataRoot) : []),
  ]);
  const deniedReadFiles = unique(SENSITIVE_HOME_FILES.flatMap((rel) => expandPathVariants(join(home, rel))));
  const deniedReadExprs = [
    ...deniedReadDirs.map((p) => `(subpath ${sbplString(p)}) (literal ${sbplString(p)})`),
    ...deniedReadFiles.map((p) => `(literal ${sbplString(p)})`),
  ].join(' ');

  const carvedReadRoots: string[] = [];
  const carvedReadFiles: string[] = [];
  const carvedTraversalAncestors: string[] = [];
  if (options.dataRoot && dataRootReal) {
    const allowedInsideDataRoot = [options.workspacePath, ...(options.extraWritableRoots ?? [])];
    for (const candidate of allowedInsideDataRoot) {
      const candidateReal = resolveExisting(resolve(candidate));
      if (candidateReal !== dataRootReal && isPathInside(dataRootReal, candidateReal)) {
        carvedReadRoots.push(...expandPathVariants(candidate));
        carvedTraversalAncestors.push(
          ...ancestorDirsBetween(dataRootReal, candidateReal).flatMap(expandPathVariants),
          ...ancestorDirsBetween(resolve(options.dataRoot), resolve(candidate)).flatMap(expandPathVariants),
        );
      }
    }
    // Single-file read-only carve-outs (e.g. user-uploaded attachments for this run/session):
    // grant `file-read*` strictly on the exact file literals and `file-read-metadata` only on
    // ancestor directories so `cp`/`unzip` can traverse without permitting `ls` or sibling reads.
    for (const fileCandidate of options.extraReadFilePaths ?? []) {
      const candidateReal = resolveExisting(resolve(fileCandidate));
      if (candidateReal !== dataRootReal && isPathInside(dataRootReal, candidateReal)) {
        carvedReadFiles.push(...expandPathVariants(fileCandidate));
        carvedTraversalAncestors.push(
          ...ancestorDirsBetween(dataRootReal, candidateReal).flatMap(expandPathVariants),
          ...ancestorDirsBetween(resolve(options.dataRoot), resolve(fileCandidate)).flatMap(expandPathVariants),
        );
      }
    }
  }
  const carvedReadSubpaths = unique(carvedReadRoots)
    .map((p) => `(subpath ${sbplString(p)}) (literal ${sbplString(p)})`)
    .join(' ');
  const carvedReadFileLiterals = unique(carvedReadFiles)
    .map((p) => `(literal ${sbplString(p)})`)
    .join(' ');
  const carvedMetadataExprs = unique(carvedTraversalAncestors)
    .map((p) => `(literal ${sbplString(p)})`)
    .join(' ');

  const lines = [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    `(allow file-write* ${allowedWriteSubpaths})`,
    '(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/ptmx") (literal "/dev/dtracehelper") (regex #"^/dev/ttys[0-9]+$") (regex #"^/dev/fd/"))',
    ...(deniedWriteExprs ? [`(deny file-write* ${deniedWriteExprs})`] : []),
    ...(deniedReadExprs ? [`(deny file-read* ${deniedReadExprs})`] : []),
    ...(carvedMetadataExprs ? [`(allow file-read-metadata ${carvedMetadataExprs})`] : []),
    ...(carvedReadSubpaths ? [`(allow file-read* ${carvedReadSubpaths})`] : []),
    ...(carvedReadFileLiterals ? [`(allow file-read* ${carvedReadFileLiterals})`] : []),
    ...(options.allowNetwork === true ? [] : ['(deny network*)']),
    '',
  ];
  return lines.join('\n');
}

export function canUseMacosSandbox(
  platform: NodeJS.Platform = process.platform,
  sandboxExecPath: string = MACOS_SANDBOX_EXEC,
): boolean {
  return platform === 'darwin' && existsSync(sandboxExecPath);
}

/**
 * Wraps a target shell command with macOS `sandbox-exec` when available.
 * Never fabricates sandboxing on unsupported platforms; returns `sandboxed: false`
 * so callers can enforce stricter F10 approval rules.
 */
export function wrapWithProcessSandbox(
  command: string,
  args: readonly string[],
  options: ProcessSandboxOptions,
): SandboxedSpawnPlan {
  const platform = options.platform ?? process.platform;
  const sandboxExecPath = options.sandboxExecPath ?? MACOS_SANDBOX_EXEC;
  if (canUseMacosSandbox(platform, sandboxExecPath)) {
    const profile = buildMacosSeatbeltProfile(options);
    return {
      command: sandboxExecPath,
      args: ['-p', profile, command, ...args],
      sandboxed: true,
      engine: 'macos-seatbelt',
      profile,
    };
  }
  return {
    command,
    args: [...args],
    sandboxed: false,
    engine: 'none',
  };
}
