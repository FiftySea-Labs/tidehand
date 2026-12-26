import { existsSync, lstatSync, mkdirSync, readlinkSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { HostError } from '../../shared/host';
import {
  isSensitiveCredentialPath,
  isSensitiveWorkspacePath,
  resolveRealOrParent,
  SENSITIVE_HOME_CREDENTIAL_DIRS,
  SENSITIVE_HOME_CREDENTIAL_FILES,
} from '../policy/sensitive-paths';
import {
  listBotWorkspacesBaseDirs,
  listIsolatedHostContainerRoots,
  listManagedSkillsBaseDirs,
} from '../policy/storage-layout';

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
  /**
   * Host-verified Owner-owned directories inside `dataRoot` (such as active managed Skill dirs
   * or the BOT's own sandbox) explicitly unlocked for write access ONLY after interactive Owner
   * approval (`mustApprove === true`). Never populated for auto-allowed or non-owner runs.
   */
  ownerApprovedDataRootWriteDirs?: readonly string[];
  extraReadDirs?: readonly string[];
  extraReadFilePaths?: readonly string[];
  immutableDirs?: readonly string[];
  excludedSubdirs?: readonly string[];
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

const SENSITIVE_HOME_LIBRARY_SUBTREE_DIRS = [
  'Library/LaunchAgents',
  'Library/Preferences',
  'Library/Cookies',
  'Library/Application Support',
] as const;

const BROAD_EXACT_ROOTS = new Set(['/', '/users', '/home', '/private', '/var', '/private/var']);

const FIXED_SYSTEM_SUBTREE_ROOTS = [
  '/etc',
  '/private/etc',
  '/system',
  '/library',
  '/usr',
  '/bin',
  '/sbin',
  '/applications',
] as const;

const NESTED_DOTENV_WRITE_DENY_RULE = '(deny file-write* (regex #"/\\.[eE][nN][vV]($|\\.)"))';
const NESTED_NPMRC_WRITE_DENY_RULE = '(deny file-write* (regex #"/\\.[nN][pP][mM][rR][cC]$"))';
const NESTED_GIT_HOOKS_WRITE_DENY_RULE =
  '(deny file-write* (regex #"/\\.[gG][iI][tT]/(([mM][oO][dD][uU][lL][eE][sS]|[wW][oO][rR][kK][tT][rR][eE][eE][sS])/.+/)?[hH][oO][oO][kK][sS]($|/)"))';
const NESTED_GIT_CONFIG_WRITE_DENY_RULE =
  '(deny file-write* (regex #"/\\.[gG][iI][tT]/(([mM][oO][dD][uU][lL][eE][sS]|[wW][oO][rR][kK][tT][rR][eE][eE][sS])/.+/)?[cC][oO][nN][fF][iI][gG]$"))';
const NESTED_TIDEHAND_WRITE_DENY_RULE = '(deny file-write* (regex #"/\\.[tT][iI][dD][eE][hH][aA][nN][dD]($|/)"))';
const NESTED_AGENTS_SKILLS_WRITE_DENY_RULE =
  '(deny file-write* (regex #"/\\.[aA][gG][eE][nN][tT][sS]/[sS][kK][iI][lL][lL][sS]($|/)"))';
const NESTED_CLAUDE_SKILLS_WRITE_DENY_RULE =
  '(deny file-write* (regex #"/\\.[cC][lL][aA][uU][dD][eE]/[sS][kK][iI][lL][lL][sS]($|/)"))';
const NESTED_SKILL_PARENT_RENAME_DENY_RULE =
  '(deny file-write-unlink file-write-create (regex #"/\\.(?:[aA][gG][eE][nN][tT][sS]|[cC][lL][aA][uU][dD][eE])$"))';
const NESTED_DOTENV_READ_DENY_RULE = '(deny file-read* (regex #"/\\.[eE][nN][vV]($|\\.)"))';
const NESTED_NPMRC_READ_DENY_RULE = '(deny file-read* (regex #"/\\.[nN][pP][mM][rR][cC]$"))';
const SAFE_DOTENV_TEMPLATE_REGEX =
  '/\\.[eE][nN][vV]\\.([eE][xX][aA][mM][pP][lL][eE]|[tT][eE][mM][pP][lL][aA][tT][eE]|[sS][aA][mM][pP][lL][eE])$';

const PROTECTED_WORKSPACE_GIT_REL_PATHS = ['.git/hooks', '.git/config'] as const;

const PROTECTED_WORKSPACE_ALWAYS_REL_PATHS = ['.env', '.npmrc'] as const;

const PROTECTED_WORKSPACE_REL_PATHS = [
  ...PROTECTED_WORKSPACE_GIT_REL_PATHS,
  ...PROTECTED_WORKSPACE_ALWAYS_REL_PATHS,
] as const;

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function expandPathVariants(target: string): string[] {
  const abs = resolve(target);
  return unique([abs, resolveRealOrParent(abs)]);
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

function escapeSbplCaseInsensitiveRegex(value: string): string {
  let out = '';
  for (const ch of value) {
    if (/[a-zA-Z]/.test(ch)) {
      out += `[${ch.toLowerCase()}${ch.toUpperCase()}]`;
    } else {
      out += escapeSbplRegex(ch);
    }
  }
  return out;
}

function sbplRegex(pattern: string): string {
  return `#"${pattern.replace(/"/g, '\\"')}"`;
}

function normalizeForRootCheck(target: string): string {
  return target.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
}

function isPathInsideCaseInsensitive(parent: string, child: string): boolean {
  const normParent = normalizeForRootCheck(resolve(parent)).toLowerCase();
  const normChild = normalizeForRootCheck(resolve(child)).toLowerCase();
  if (normParent === '/') return true;
  return normChild === normParent || normChild.startsWith(`${normParent}/`);
}

function isUnsafeExtraWritableRoot(
  candidate: string,
  context: { home: string; dataRoot?: string; workspacePath: string },
): boolean {
  if (!candidate || !isAbsolute(candidate)) return true;
  const candidateVariants = expandPathVariants(candidate);
  const homeVariants = unique([...expandPathVariants(context.home), ...expandPathVariants(homedir())]);
  const dataRootReal = context.dataRoot ? resolveRealOrParent(context.dataRoot) : undefined;
  const workspaceReal = resolveRealOrParent(context.workspacePath);

  for (const variant of candidateVariants) {
    const norm = normalizeForRootCheck(variant);
    const lower = norm.toLowerCase();
    if (dirname(variant) === variant || BROAD_EXACT_ROOTS.has(lower)) {
      return true;
    }
    if (FIXED_SYSTEM_SUBTREE_ROOTS.some((sysRoot) => isPathInsideCaseInsensitive(sysRoot, variant))) {
      return true;
    }
    for (const homeVariant of homeVariants) {
      // Reject `$HOME` itself and any ancestor directory of `$HOME`.
      if (isPathInsideCaseInsensitive(variant, homeVariant)) {
        return true;
      }
      // Reject both descendants and ancestors of sensitive home dirs/files (blocks `~/.config`, `~/.docker`, `~/Library`, etc.).
      for (const rel of SENSITIVE_HOME_CREDENTIAL_DIRS) {
        const target = join(homeVariant, rel);
        if (isPathInsideCaseInsensitive(target, variant) || isPathInsideCaseInsensitive(variant, target)) {
          return true;
        }
      }
      for (const rel of SENSITIVE_HOME_CREDENTIAL_FILES) {
        const target = join(homeVariant, rel);
        if (isPathInsideCaseInsensitive(target, variant) || isPathInsideCaseInsensitive(variant, target)) {
          return true;
        }
      }
      for (const rel of SENSITIVE_HOME_LIBRARY_SUBTREE_DIRS) {
        const target = join(homeVariant, rel);
        if (isPathInsideCaseInsensitive(target, variant) || isPathInsideCaseInsensitive(variant, target)) {
          return true;
        }
      }
    }
    if (isSensitiveCredentialPath(norm) || isSensitiveWorkspacePath(norm)) {
      return true;
    }
    if (dataRootReal && context.dataRoot) {
      const variantReal = resolveRealOrParent(variant);
      for (const container of listIsolatedHostContainerRoots(context.dataRoot)) {
        const containerReal = resolveRealOrParent(container);
        if (variantReal === containerReal || isPathInside(variantReal, containerReal)) {
          return true;
        }
        if (isPathInside(containerReal, variantReal) && !isPathInside(workspaceReal, variantReal)) {
          return true;
        }
      }
    }
  }
  return false;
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
    if (typeof extra !== 'string' || !extra.trim() || !isAbsolute(extra)) continue;
    try {
      const safe = resolveWriteAreaSafePath(extra, [options.workspacePath, ...safeExtraWritableRoots]);
      if (isUnsafeExtraWritableRoot(safe, { home, dataRoot: options.dataRoot, workspacePath: options.workspacePath })) {
        continue;
      }
      safeExtraWritableRoots.push(safe);
    } catch {
      // Fail-closed: refuse extra writable root that traverses a symlink inside a writable area.
    }
  }
  const safeOwnerApprovedDataRootWrites: string[] = [];
  if (options.dataRoot && options.ownerApprovedDataRootWriteDirs?.length) {
    const dataRootRealForWrites = resolveRealOrParent(options.dataRoot);
    const allowedAssetBaseDirs = unique([
      ...listManagedSkillsBaseDirs(options.dataRoot),
      ...listBotWorkspacesBaseDirs(options.dataRoot),
    ]).map((dir) => resolveRealOrParent(dir));
    for (const candidate of options.ownerApprovedDataRootWriteDirs) {
      if (typeof candidate !== 'string' || !candidate.trim() || !isAbsolute(candidate)) continue;
      try {
        const safe = resolveWriteAreaSafePath(candidate, [
          options.workspacePath,
          ...safeExtraWritableRoots,
          ...safeOwnerApprovedDataRootWrites,
        ]);
        const safeReal = resolveRealOrParent(safe);
        const insideSeparatedAssets = allowedAssetBaseDirs.some(
          (base) => safeReal !== base && isPathInside(base, safeReal),
        );
        const insideLegacyDataRoot =
          safeReal !== dataRootRealForWrites && isPathInside(dataRootRealForWrites, safeReal);
        if (
          safeReal === dataRootRealForWrites ||
          (!insideSeparatedAssets && !insideLegacyDataRoot) ||
          isSensitiveCredentialPath(safeReal) ||
          isSensitiveWorkspacePath(safeReal)
        ) {
          continue;
        }
        const relToDataRoot = insideLegacyDataRoot
          ? relative(dataRootRealForWrites, safeReal).replace(/\\/g, '/').toLowerCase()
          : '';
        if (
          insideLegacyDataRoot &&
          (!relToDataRoot ||
            relToDataRoot.startsWith('vault') ||
            relToDataRoot.includes('tidehand.db') ||
            relToDataRoot.includes('workspace.sqlite') ||
            relToDataRoot.includes('state.sqlite') ||
            relToDataRoot.includes('master.key'))
        ) {
          continue;
        }
        safeOwnerApprovedDataRootWrites.push(safe);
      } catch {
        // Fail-closed on symlink traversal inside writable roots.
      }
    }
  }
  const writableCandidates = [...baseWriteRoots, ...safeExtraWritableRoots, ...safeOwnerApprovedDataRootWrites];
  const writableReal = unique(writableCandidates.flatMap(expandPathVariants));
  const allowedWriteSubpaths = writableReal.map((p) => `(subpath ${sbplString(p)})`).join(' ');

  const protectedRootVariants = unique(
    [options.workspacePath, ...safeExtraWritableRoots, ...safeOwnerApprovedDataRootWrites].flatMap(expandPathVariants),
  );
  // Protect `.env`, `.env.*`, and `.npmrc` via root literal/subpath rules across every writable root,
  // and emit root literal/subpath rules for existing `.git/hooks` and `.git/config` alongside the
  // unconditional case-insensitive regex rules below (which always block `.git/hooks`, `.git/config`,
  // `.git/modules/*/config`, and `.git/worktrees/*/config` in fresh and nested repositories).
  const protectedWorkspacePaths = unique(
    protectedRootVariants.flatMap((root) => {
      const always = PROTECTED_WORKSPACE_ALWAYS_REL_PATHS.map((rel) => join(root, rel));
      const gitProtected = existsSync(join(root, '.git'))
        ? PROTECTED_WORKSPACE_GIT_REL_PATHS.map((rel) => join(root, rel))
        : [];
      return [...always, ...gitProtected];
    }),
  );
  const protectedEnvDotRegexExprs = protectedRootVariants.map(
    (root) => `(regex ${sbplRegex(`^${escapeSbplRegex(root)}/\\.env\\.`)})`,
  );
  const protectedImmutablePaths = unique(
    protectedRootVariants.flatMap((root) =>
      (options.immutableDirs ?? [])
        .map((rel) =>
          rel
            .trim()
            .replace(/\\/g, '/')
            .replace(/^\/+|\/+$/g, ''),
        )
        .filter((rel) => rel.length > 0 && !rel.includes('..'))
        .map((rel) => join(root, rel)),
    ),
  );
  const deniedWriteExprs = [
    ...protectedWorkspacePaths.map((p) => `(literal ${sbplString(p)}) (subpath ${sbplString(p)})`),
    ...protectedImmutablePaths.map((p) => `(literal ${sbplString(p)}) (subpath ${sbplString(p)})`),
    ...protectedEnvDotRegexExprs,
  ].join(' ');

  // Prevent parent-directory rename/unlink bypass of existing protected subpaths (e.g. `mv .git .git_bak && mkdir .git`).
  // Holder-folder unlink/create denials apply to directories already present on disk, while the
  // unconditional `.git/hooks` and `.git/config` regex rules still deny writing hooks or config in fresh repositories.
  const holderFolderPaths = unique(
    protectedRootVariants.flatMap((root) =>
      PROTECTED_WORKSPACE_REL_PATHS.flatMap((rel) => holderFoldersBetween(root, join(root, rel))),
    ),
  ).filter((holder) => existsSync(holder));
  const deniedHolderFolderExprs = holderFolderPaths.map((p) => `(literal ${sbplString(p)})`).join(' ');

  // Always deny reading `dataRoot` (host SQLite, Vault, backups, runtimes) AND separated
  // managed `bots/` + `skills/` container roots so sibling BOT workspaces and unauthorized/disabled
  // skills stay strictly isolated. Carve out read access strictly for the current workspace subpath,
  // explicitly approved writes, and subject-filtered `extraReadDirs` (own BOT sandbox & active skills),
  // plus traversal metadata for ancestor directories after the broad `deny file-read*` rule (SBPL last-match wins).
  const isolatedContainers = options.dataRoot ? listIsolatedHostContainerRoots(options.dataRoot) : [];
  const deniedReadDirs = unique([
    ...SENSITIVE_HOME_CREDENTIAL_DIRS.flatMap((rel) => expandPathVariants(join(home, rel))),
    ...isolatedContainers.flatMap(expandPathVariants),
  ]);
  const deniedReadFiles = unique(SENSITIVE_HOME_CREDENTIAL_FILES.flatMap((rel) => expandPathVariants(join(home, rel))));
  const deniedReadExprs = [
    ...deniedReadDirs.map((p) => `(subpath ${sbplString(p)}) (literal ${sbplString(p)})`),
    ...deniedReadFiles.map((p) => `(literal ${sbplString(p)})`),
  ].join(' ');

  const carvedReadRoots: string[] = [];
  const carvedReadFiles: string[] = [];
  const carvedTraversalAncestors: string[] = [];
  if (isolatedContainers.length > 0) {
    const allowedInsideContainers = [
      options.workspacePath,
      ...safeExtraWritableRoots,
      ...safeOwnerApprovedDataRootWrites,
      ...(options.extraReadDirs ?? []),
    ];
    for (const container of isolatedContainers) {
      const containerReal = resolveRealOrParent(container);
      const containerResolved = resolve(container);
      for (const candidate of allowedInsideContainers) {
        const candidateReal = resolveRealOrParent(candidate);
        if (candidateReal !== containerReal && isPathInside(containerReal, candidateReal)) {
          carvedReadRoots.push(...expandPathVariants(candidate));
          carvedTraversalAncestors.push(
            ...ancestorDirsBetween(containerReal, candidateReal).flatMap(expandPathVariants),
            ...ancestorDirsBetween(containerResolved, resolve(candidate)).flatMap(expandPathVariants),
          );
        }
      }
      // Single-file read-only carve-outs (e.g. user-uploaded attachments for this run/session):
      // grant `file-read*` strictly on the exact file literals and `file-read-metadata` only on
      // ancestor directories so `cp`/`unzip` can traverse without permitting `ls` or sibling reads.
      for (const fileCandidate of options.extraReadFilePaths ?? []) {
        const candidateReal = resolveRealOrParent(fileCandidate);
        if (candidateReal !== containerReal && isPathInside(containerReal, candidateReal)) {
          carvedReadFiles.push(...expandPathVariants(fileCandidate));
          carvedTraversalAncestors.push(
            ...ancestorDirsBetween(containerReal, candidateReal).flatMap(expandPathVariants),
            ...ancestorDirsBetween(containerResolved, resolve(fileCandidate)).flatMap(expandPathVariants),
          );
        }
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

  const safeDotenvTemplateAllowExprs = protectedRootVariants
    .map((root) => `(require-all (subpath ${sbplString(root)}) (regex ${sbplRegex(SAFE_DOTENV_TEMPLATE_REGEX)}))`)
    .join(' ');

  const normalizedExcludedRels = unique(
    (options.excludedSubdirs ?? [])
      .map((rel) =>
        rel
          .trim()
          .replace(/\\/g, '/')
          .replace(/^\/+|\/+$/g, ''),
      )
      .filter((rel) => rel.length > 0 && !rel.split('/').includes('..')),
  );
  const deniedExcludedPaths = unique(
    protectedRootVariants.flatMap((root) => normalizedExcludedRels.map((rel) => join(root, rel))),
  );
  const deniedExcludedRegexExprs = unique(
    protectedRootVariants.flatMap((root) =>
      normalizedExcludedRels.map(
        (rel) => `(regex ${sbplRegex(`^${escapeSbplRegex(root)}/${escapeSbplCaseInsensitiveRegex(rel)}($|/)`)})`,
      ),
    ),
  );
  const deniedExcludedExprs = [
    ...deniedExcludedPaths.map((p) => `(literal ${sbplString(p)}) (subpath ${sbplString(p)})`),
    ...deniedExcludedRegexExprs,
  ].join(' ');

  const lines = [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    `(allow file-write* ${allowedWriteSubpaths})`,
    '(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/ptmx") (literal "/dev/dtracehelper") (regex #"^/dev/ttys[0-9]+$") (regex #"^/dev/fd/"))',
    ...(deniedWriteExprs ? [`(deny file-write* ${deniedWriteExprs})`] : []),
    NESTED_DOTENV_WRITE_DENY_RULE,
    NESTED_NPMRC_WRITE_DENY_RULE,
    NESTED_GIT_HOOKS_WRITE_DENY_RULE,
    NESTED_GIT_CONFIG_WRITE_DENY_RULE,
    NESTED_TIDEHAND_WRITE_DENY_RULE,
    NESTED_AGENTS_SKILLS_WRITE_DENY_RULE,
    NESTED_CLAUDE_SKILLS_WRITE_DENY_RULE,
    NESTED_SKILL_PARENT_RENAME_DENY_RULE,
    ...(deniedHolderFolderExprs ? [`(deny file-write-unlink file-write-create ${deniedHolderFolderExprs})`] : []),
    ...(deniedReadExprs ? [`(deny file-read* ${deniedReadExprs})`] : []),
    ...(carvedMetadataExprs ? [`(allow file-read-metadata ${carvedMetadataExprs})`] : []),
    ...(carvedReadSubpaths ? [`(allow file-read* ${carvedReadSubpaths})`] : []),
    ...(carvedReadFileLiterals ? [`(allow file-read* ${carvedReadFileLiterals})`] : []),
    NESTED_DOTENV_READ_DENY_RULE,
    NESTED_NPMRC_READ_DENY_RULE,
    ...(safeDotenvTemplateAllowExprs ? [`(allow file-read* ${safeDotenvTemplateAllowExprs})`] : []),
    ...(deniedExcludedExprs ? [`(deny file-read* file-write* ${deniedExcludedExprs})`] : []),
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
