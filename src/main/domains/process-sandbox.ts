import { existsSync, lstatSync, mkdirSync, readlinkSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { HostError } from '../../shared/host';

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

const PROTECTED_WORKSPACE_GIT_REL_PATHS = ['.git/hooks', '.git/config'] as const;

const PROTECTED_WORKSPACE_ALWAYS_REL_PATHS = ['.env', '.npmrc'] as const;

const PROTECTED_WORKSPACE_REL_PATHS = [
  ...PROTECTED_WORKSPACE_GIT_REL_PATHS,
  ...PROTECTED_WORKSPACE_ALWAYS_REL_PATHS,
] as const;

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

const MAX_SYMLINK_HOPS = 40;

/**
 * Resolves `target` component-by-component and rejects any symlink that resides
 * strictly inside one of the writable root directories (prevents symlink swap
 * escape from an authorized writable area).
 */
export function resolveWriteAreaSafePath(target: string, writableRoots: readonly string[]): string {
  const realRoots = unique(
    writableRoots.map((root) => {
      try {
        return realpathSync(resolve(root));
      } catch {
        return resolve(root);
      }
    }),
  );
  const isStrictlyInsideAnyRoot = (candidate: string): boolean =>
    realRoots.some((root) => {
      const rel = relative(root, candidate);
      return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
    });

  let current = resolve(target);
  for (let hops = 0; hops < MAX_SYMLINK_HOPS; hops++) {
    const parts = current.split(sep).filter(Boolean);
    let prefix = isAbsolute(current) ? sep : '';
    let followed = false;
    for (let i = 0; i < parts.length; i++) {
      prefix = prefix === sep ? `${sep}${parts[i]!}` : join(prefix, parts[i]!);
      let st: ReturnType<typeof lstatSync>;
      try {
        st = lstatSync(prefix);
      } catch {
        // Non-existent trailing path component; stop descending.
        return current;
      }
      if (st.isSymbolicLink()) {
        if (isStrictlyInsideAnyRoot(prefix)) {
          throw new HostError('SENSITIVE_PATH_BLOCKED', {
            path: target,
            reason: 'Symlink inside writable workspace area is refused.',
          });
        }
        const linkTarget = readlinkSync(prefix);
        const resolvedLink = isAbsolute(linkTarget) ? resolve(linkTarget) : resolve(dirname(prefix), linkTarget);
        const remainder = parts.slice(i + 1);
        current = remainder.length > 0 ? resolve(resolvedLink, ...remainder) : resolvedLink;
        followed = true;
        break;
      }
    }
    if (!followed) return current;
  }
  throw new HostError('SENSITIVE_PATH_BLOCKED', {
    path: target,
    reason: 'Too many symbolic links while resolving writable path.',
  });
}

function holderFoldersBetween(workspaceRoot: string, protectedPath: string): string[] {
  const resolvedRoot = resolve(workspaceRoot);
  const resolvedProtected = resolve(protectedPath);
  if (!isPathInside(resolvedRoot, resolvedProtected) || resolvedRoot === resolvedProtected) return [];
  const holders: string[] = [];
  let cursor = dirname(resolvedProtected);
  while (cursor !== resolvedRoot && isPathInside(resolvedRoot, cursor)) {
    holders.push(cursor);
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return holders;
}

function sbplString(value: string): string {
  return JSON.stringify(value);
}

function escapeSbplRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function sbplRegex(pattern: string): string {
  return `#"${pattern.replace(/"/g, '\\"')}"`;
}

/**
 * Generates a macOS Seatbelt (SBPL) process-confinement profile
 * hardened with credential-read denial and
 * default-off network access for controlled shell runs.
 */
export function buildMacosSeatbeltProfile(options: ProcessSandboxOptions): string {
  const home = options.homeDir ?? homedir();
  const sandboxTmp = resolveSandboxTempDir();
  const baseWriteRoots = [options.workspacePath, sandboxTmp];
  const safeExtraWritableRoots: string[] = [];
  for (const extra of options.extraWritableRoots ?? []) {
    try {
      const safe = resolveWriteAreaSafePath(extra, [options.workspacePath, ...safeExtraWritableRoots]);
      safeExtraWritableRoots.push(safe);
    } catch {
      // Fail-closed: refuse extra writable root that traverses a symlink inside a writable area.
    }
  }
  const writableCandidates = [...baseWriteRoots, ...safeExtraWritableRoots];
  const writableReal = unique(writableCandidates.flatMap(expandPathVariants));
  const allowedWriteSubpaths = writableReal.map((p) => `(subpath ${sbplString(p)})`).join(' ');

  const workspaceVariants = expandPathVariants(options.workspacePath);
  // Protect `.env`, `.env.*`, and `.npmrc` unconditionally, while only protecting `.git/hooks`
  // and `.git/config` once `.git` already exists so fresh workspaces can run `git init` cleanly.
  const protectedWorkspacePaths = unique(
    workspaceVariants.flatMap((root) => {
      const always = PROTECTED_WORKSPACE_ALWAYS_REL_PATHS.map((rel) => join(root, rel));
      const gitProtected = existsSync(join(root, '.git'))
        ? PROTECTED_WORKSPACE_GIT_REL_PATHS.map((rel) => join(root, rel))
        : [];
      return [...always, ...gitProtected];
    }),
  );
  const protectedEnvDotRegexExprs = workspaceVariants.map(
    (root) => `(regex ${sbplRegex(`^${escapeSbplRegex(root)}/\\.env\\.`)})`,
  );
  const deniedWriteExprs = [
    ...protectedWorkspacePaths.map((p) => `(literal ${sbplString(p)}) (subpath ${sbplString(p)})`),
    ...protectedEnvDotRegexExprs,
  ].join(' ');

  // Prevent parent-directory rename/unlink bypass of protected subpaths (e.g. `mv .git .git_bak && mkdir .git`).
  // Only deny creation/unlink on holder folders that already exist on disk so fresh workspaces
  // without `.git` can still initialize repositories (`git init`).
  const holderFolderPaths = unique(
    workspaceVariants.flatMap((root) =>
      PROTECTED_WORKSPACE_REL_PATHS.flatMap((rel) => holderFoldersBetween(root, join(root, rel))),
    ),
  ).filter((holder) => existsSync(holder));
  const deniedHolderFolderExprs = holderFolderPaths.map((p) => `(literal ${sbplString(p)})`).join(' ');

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
    const allowedInsideDataRoot = [options.workspacePath, ...safeExtraWritableRoots];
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
    ...(deniedHolderFolderExprs ? [`(deny file-write-unlink file-write-create ${deniedHolderFolderExprs})`] : []),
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
