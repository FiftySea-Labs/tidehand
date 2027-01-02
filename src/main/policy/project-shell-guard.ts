import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import type { Store } from '../../shared/host';
import { PROJECT_MANIFEST_FILE, PROJECT_METADATA_DIR, type ProjectRecord } from '../../shared/projects';
import { STORE_TABLES } from '../../shared/store-tables';
import {
  doesPathContainImmutableDir,
  isPathInImmutableDir,
  isProjectMetadataRelPath,
  normalizeProjectRelPath,
  readProjectImmutableDirsSync,
} from './project-scope';
import { normalizePathForCompare, resolveRealOrParent, resolveRealOrParentStrict } from './sensitive-paths';
import {
  extractEmbeddedSubstitutions,
  isHeredocOp,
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

export interface ProjectProtectionRoot {
  readonly rootPath: string;
  readonly projectId?: string;
  readonly projectName?: string;
  readonly immutableDirs?: readonly string[];
}

export type ProjectProtectedTargetKind = 'project_config' | 'project_memory' | 'project_metadata' | 'immutable_dir';

export type ProjectProtectedAction = 'read' | 'write' | 'delete' | 'unverified';

export interface ProjectProtectedHit {
  readonly kind: ProjectProtectedTargetKind;
  readonly action: ProjectProtectedAction;
  readonly projectRoot: string;
  readonly projectId?: string;
  readonly projectName?: string;
  readonly relPath: string;
  readonly matchedImmutableDir?: string;
}

export interface ProjectProtectedTargetSummary {
  readonly projectName?: string;
  readonly relPath: string;
}

export interface ShellProjectProtectionReport {
  readonly hits: readonly ProjectProtectedHit[];
  readonly hasMutationOrUnverified: boolean;
  readonly hasMetadataReadOnly: boolean;
  readonly hasImmutableReadOnly: boolean;
  readonly mutationReasonCodes: readonly string[];
  readonly readReasonCodes: readonly string[];
}

const MAX_GUARD_DEPTH = 3;
const SHELL_VAR_ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;
const FLAG_VALUE_ASSIGN_RE = /^(--?[A-Za-z0-9_-]+)=(.+)$/s;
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
const DD_OF_RE = /^of=(.+)$/is;
const DD_IF_RE = /^if=(.+)$/is;
const RELATIVE_DOT_TIDEHAND_RE = /(?:^|[\s"'`=(/,\\])(?:\.\/)?\.tidehand(?:$|[\s"'`)/,\\])/i;
const HOME_DOT_TIDEHAND_RE = /(?:~|\$\{?HOME\}?)[\\/]\.tidehand(?:$|[\s"'`)/,\\])/i;

interface ResolvedProjectRoot {
  readonly rawRoot: string;
  readonly realRoot: string;
  readonly compareRealRoot: string;
  readonly compareRawRoot: string;
  readonly projectId?: string;
  readonly projectName?: string;
  readonly immutableDirs: readonly string[];
  readonly implicitRelativeOnly: boolean;
}

function isWithinNormalizedDir(compareCandidate: string, compareDir: string): boolean {
  if (compareCandidate === compareDir) return true;
  const prefix = compareDir.endsWith(sep) ? compareDir : `${compareDir}${sep}`;
  return compareCandidate.startsWith(prefix);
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

function isExplicitHomePath(raw: string): boolean {
  return raw === '~' || raw.startsWith('~/') || raw.startsWith('$HOME') || raw.startsWith(`$` + `{HOME}`);
}

function hasComplexParamExpansion(raw: string): boolean {
  if (!raw.includes('${')) return false;
  const re = /\$\{([^}]*)\}/g;
  let match: RegExpExecArray | null = re.exec(raw);
  while (match !== null) {
    const body = match[1] ?? '';
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(body)) return true;
    match = re.exec(raw);
  }
  return false;
}

const GLOB_REGEX_META_CHARS: ReadonlySet<string> = new Set(['.', '+', '^', '$', '{', '}', '(', ')', '|', '\\', ']']);

function globMatchesLiteral(pattern: string, target: string): boolean {
  if (!/[*?[\]]/.test(pattern)) return false;
  if (pattern === '[' || pattern === ']' || pattern === '[[' || pattern === ']]') return false;
  let regexSrc = '^';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === '*') {
      regexSrc += '.*';
    } else if (ch === '?') {
      regexSrc += '.';
    } else if (ch === '[') {
      const closeIdx = pattern.indexOf(']', i + 1);
      if (closeIdx < 0) {
        regexSrc += '\\[';
      } else {
        const body = pattern.slice(i + 1, closeIdx);
        regexSrc += `[${body.replace(/\\/g, '\\\\')}]`;
        i = closeIdx;
      }
    } else if (GLOB_REGEX_META_CHARS.has(ch)) {
      regexSrc += `\\${ch}`;
    } else {
      regexSrc += ch;
    }
  }
  regexSrc += '$';
  try {
    return new RegExp(regexSrc, 'i').test(target);
  } catch {
    return false;
  }
}

function classifyMetadataKind(relPosix: string): 'project_config' | 'project_memory' | 'project_metadata' {
  const lower = relPosix.toLowerCase();
  if (
    lower === `${PROJECT_METADATA_DIR}/project.json` ||
    lower === `${PROJECT_METADATA_DIR}/automations.json` ||
    lower.endsWith(`/${PROJECT_METADATA_DIR}/project.json`) ||
    lower.endsWith(`/${PROJECT_METADATA_DIR}/automations.json`)
  ) {
    return 'project_config';
  }
  if (
    lower === `${PROJECT_METADATA_DIR}/memory` ||
    lower.startsWith(`${PROJECT_METADATA_DIR}/memory/`) ||
    lower.includes(`/${PROJECT_METADATA_DIR}/memory/`) ||
    lower.endsWith(`/${PROJECT_METADATA_DIR}/memory`)
  ) {
    return 'project_memory';
  }
  return 'project_metadata';
}

function resolveProtectionRoots(
  projectProtections: readonly ProjectProtectionRoot[] | undefined,
  fallbackRoot: string | undefined,
): ResolvedProjectRoot[] {
  if (projectProtections !== undefined) {
    const seen = new Set<string>();
    const roots: ResolvedProjectRoot[] = [];
    for (const prj of projectProtections) {
      if (!prj.rootPath?.trim()) continue;
      const rawRoot = resolve(prj.rootPath.trim());
      const realRoot = resolveRealOrParent(rawRoot);
      const compareRealRoot = normalizePathForCompare(realRoot);
      if (seen.has(compareRealRoot)) continue;
      seen.add(compareRealRoot);
      roots.push({
        rawRoot,
        realRoot,
        compareRealRoot,
        compareRawRoot: normalizePathForCompare(rawRoot),
        projectId: prj.projectId,
        projectName: prj.projectName,
        immutableDirs: (prj.immutableDirs ?? []).map(normalizeProjectRelPath).filter(Boolean),
        implicitRelativeOnly: false,
      });
    }
    return roots;
  }

  // Standalone fallback (e.g., stateless unit tests calling `assessShellCommand(cmd)` without store context):
  // guard relative `.tidehand/...` references against the workspace/cwd root without falsely matching `~/.tidehand`.
  const implicitBase = resolve(fallbackRoot?.trim() || process.cwd());
  const realRoot = resolveRealOrParent(implicitBase);
  return [
    {
      rawRoot: implicitBase,
      realRoot,
      compareRealRoot: normalizePathForCompare(realRoot),
      compareRawRoot: normalizePathForCompare(implicitBase),
      immutableDirs: [],
      implicitRelativeOnly: true,
    },
  ];
}

/**
 * Collects all active (non-archived) project protection roots from `store`,
 * matching the canonical active-project coverage enforced by structured workspace writes.
 * If `fallbackWorkspacePath` contains a `.tidehand/project.json` on disk not yet in `store`,
 * it is appended so local project directories stay protected in standalone/test runs.
 */
export function collectActiveProjectProtections(
  store: Store | undefined,
  fallbackWorkspacePath?: string,
): ProjectProtectionRoot[] {
  const roots: ProjectProtectionRoot[] = [];
  const seen = new Set<string>();
  const add = (entry: ProjectProtectionRoot) => {
    const real = resolveRealOrParent(entry.rootPath);
    const key = normalizePathForCompare(real);
    if (seen.has(key)) return;
    seen.add(key);
    roots.push(entry);
  };

  if (store) {
    const projects = store.list<ProjectRecord>(STORE_TABLES.projects);
    for (const prj of projects) {
      if (prj.archived || !prj.rootPath?.trim()) continue;
      const immutableDirs = readProjectImmutableDirsSync(prj.rootPath);
      add({
        rootPath: prj.rootPath,
        projectId: prj.id,
        projectName: prj.name,
        ...(immutableDirs.length > 0 ? { immutableDirs } : {}),
      });
    }
  }

  if (fallbackWorkspacePath?.trim()) {
    const manifestPath = join(fallbackWorkspacePath, PROJECT_METADATA_DIR, PROJECT_MANIFEST_FILE);
    if (existsSync(manifestPath)) {
      const immutableDirs = readProjectImmutableDirsSync(fallbackWorkspacePath);
      add({
        rootPath: fallbackWorkspacePath,
        ...(immutableDirs.length > 0 ? { immutableDirs } : {}),
      });
    }
  }

  return roots;
}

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

function actionSeverity(action: ProjectProtectedAction): number {
  switch (action) {
    case 'delete':
      return 4;
    case 'write':
      return 3;
    case 'unverified':
      return 2;
    case 'read':
      return 1;
  }
}

function normalizeScriptBin(bin: string): string {
  const lower = bin.toLowerCase();
  if (SCRIPT_EVAL_BINS.has(lower)) return lower;
  const ver = /^(python|ruby|perl|php)\d+(?:\.\d+)*$/i.exec(lower);
  return ver?.[1]?.toLowerCase() ?? lower;
}

function reasonCodeForHit(hit: ProjectProtectedHit): { mutation?: string; read?: string } {
  if (hit.action === 'read') {
    if (hit.kind === 'project_memory') return { read: 'SHELL_PROJECT_MEMORY' };
    if (hit.kind === 'project_config' || hit.kind === 'project_metadata') {
      return { read: 'SHELL_PROJECT_METADATA_READ' };
    }
    return {};
  }
  if (hit.kind === 'immutable_dir') {
    return {
      mutation: hit.action === 'delete' ? 'SHELL_PROJECT_IMMUTABLE_DELETE' : 'SHELL_PROJECT_IMMUTABLE_WRITE',
    };
  }
  if (hit.action === 'delete') return { mutation: 'SHELL_PROJECT_DELETE' };
  if (hit.kind === 'project_config' && hit.action === 'write') return { mutation: 'SHELL_PROJECT_CONFIG_WRITE' };
  if (hit.action === 'write') return { mutation: 'SHELL_PROJECT_WRITE' };
  if (hit.kind === 'project_memory') return { mutation: 'SHELL_PROJECT_MEMORY' };
  return { mutation: 'SHELL_PROJECT_METADATA' };
}

/**
 * Inspects a POSIX shell command against canonical active project protection roots
 * (`<projectRoot>/.tidehand/**` and `<projectRoot>/<immutableDir>/**`) with `cd`/variable
 * tracking, realpath symlink resolution, and per-segment action classification
 * (`read`, `write`, `delete`, `unverified`).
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

  const matchPathAgainstRoots = (
    rawToken: string,
    expandedToken: string,
    baseDir: string,
    action: ProjectProtectedAction,
    opts?: { checkAncestorDeletion?: boolean; allowGlobMatch?: boolean },
  ) => {
    if (
      !expandedToken ||
      expandedToken === '[' ||
      expandedToken === ']' ||
      expandedToken === '[[' ||
      expandedToken === ']]' ||
      expandedToken === '/dev/null' ||
      expandedToken === '/dev/stdout' ||
      expandedToken === '/dev/stderr'
    ) {
      return;
    }
    if (/^https?:\/\//i.test(expandedToken)) return;

    const flagAssign = FLAG_VALUE_ASSIGN_RE.exec(expandedToken);
    if (flagAssign) {
      matchPathAgainstRoots(rawToken, flagAssign[2]!, baseDir, action, opts);
      return;
    }
    const varAssign = SHELL_VAR_ASSIGN_RE.exec(expandedToken);
    if (varAssign) {
      matchPathAgainstRoots(rawToken, varAssign[2]!, baseDir, action, opts);
      return;
    }

    const explicitHome = isExplicitHomePath(rawToken);
    const absCandidate = isAbsolute(expandedToken) ? expandedToken : resolve(baseDir, expandedToken);
    let resolvedCandidate: string | undefined;
    let symlinkLoop = false;
    try {
      resolvedCandidate = resolveRealOrParentStrict(absCandidate);
    } catch {
      // Fail closed on symlink loops or unresolvable symlink chains inside a project root.
      symlinkLoop = true;
      resolvedCandidate = absCandidate;
    }

    const candidates = [absCandidate, resolvedCandidate].filter((p): p is string => Boolean(p));

    for (const root of roots) {
      if (root.implicitRelativeOnly && (explicitHome || isAbsolute(rawToken))) {
        continue;
      }

      let matched = false;
      for (const cand of candidates) {
        const compareCand = normalizePathForCompare(cand);
        const insideReal = isWithinNormalizedDir(compareCand, root.compareRealRoot);
        const insideRaw = isWithinNormalizedDir(compareCand, root.compareRawRoot);
        if (!insideReal && !insideRaw) continue;

        const baseForRel = insideReal ? root.realRoot : root.rawRoot;
        const relNative = relative(baseForRel, cand);
        const relPosix = relNative ? relNative.split(sep).join('/') : '';

        if (symlinkLoop && (isProjectMetadataRelPath(relPosix) || relPosix === '')) {
          recordHit({
            kind: 'project_metadata',
            action: 'unverified',
            projectRoot: root.realRoot,
            projectId: root.projectId,
            projectName: root.projectName,
            relPath: relPosix || PROJECT_METADATA_DIR,
          });
          matched = true;
          break;
        }

        if (relPosix && isProjectMetadataRelPath(relPosix)) {
          recordHit({
            kind: classifyMetadataKind(relPosix),
            action,
            projectRoot: root.realRoot,
            projectId: root.projectId,
            projectName: root.projectName,
            relPath: relPosix,
          });
          matched = true;
          break;
        }

        if (opts?.checkAncestorDeletion && relPosix === '' && !root.implicitRelativeOnly) {
          recordHit({
            kind: 'project_metadata',
            action,
            projectRoot: root.realRoot,
            projectId: root.projectId,
            projectName: root.projectName,
            relPath: PROJECT_METADATA_DIR,
          });
          matched = true;
          break;
        }

        if (root.immutableDirs.length > 0) {
          const imm = isPathInImmutableDir(root.realRoot, cand, root.immutableDirs);
          if (imm.blocked) {
            recordHit({
              kind: 'immutable_dir',
              action,
              projectRoot: root.realRoot,
              projectId: root.projectId,
              projectName: root.projectName,
              relPath: relPosix || imm.matchedDir || '',
              matchedImmutableDir: imm.matchedDir,
            });
            matched = true;
            break;
          }
          if (opts?.checkAncestorDeletion) {
            const anc = doesPathContainImmutableDir(root.realRoot, cand, root.immutableDirs);
            if (anc.blocked) {
              recordHit({
                kind: 'immutable_dir',
                action,
                projectRoot: root.realRoot,
                projectId: root.projectId,
                projectName: root.projectName,
                relPath: relPosix || anc.matchedDir || '',
                matchedImmutableDir: anc.matchedDir,
              });
              matched = true;
              break;
            }
          }
        }
      }

      // Catch glob patterns in mutating commands targeting `.tidehand` or `immutableDirs` (e.g. `rm -rf .tide*`).
      if (!matched && opts?.allowGlobMatch && /[*?[\]]/.test(expandedToken) && !root.implicitRelativeOnly) {
        const parentDir = dirname(absCandidate);
        const parentCompare = normalizePathForCompare(resolveRealOrParent(parentDir));
        if (isWithinNormalizedDir(parentCompare, root.compareRealRoot)) {
          const leafPattern = posix.basename(expandedToken.replace(/\\/g, '/'));
          const parentRel = relative(root.realRoot, resolveRealOrParent(parentDir)).split(sep).join('/');
          if (!parentRel && globMatchesLiteral(leafPattern, PROJECT_METADATA_DIR)) {
            recordHit({
              kind: 'project_metadata',
              action,
              projectRoot: root.realRoot,
              projectId: root.projectId,
              projectName: root.projectName,
              relPath: PROJECT_METADATA_DIR,
            });
          } else {
            for (const dir of root.immutableDirs) {
              const topSeg = dir.split('/')[0] ?? '';
              if (!parentRel && topSeg && globMatchesLiteral(leafPattern, topSeg)) {
                recordHit({
                  kind: 'immutable_dir',
                  action,
                  projectRoot: root.realRoot,
                  projectId: root.projectId,
                  projectName: root.projectName,
                  relPath: dir,
                  matchedImmutableDir: dir,
                });
              }
            }
          }
        }
      }
    }
  };

  const findEnclosingProjectRoots = (dirPath: string): ResolvedProjectRoot[] => {
    const compareDir = normalizePathForCompare(resolveRealOrParent(dirPath));
    return roots.filter((r) => !r.implicitRelativeOnly && isWithinNormalizedDir(compareDir, r.compareRealRoot));
  };

  const inspectInlinePayloadForProjectPaths = (payload: string, baseDir: string) => {
    if (!payload.trim()) return;
    const comparePayload = normalizePathForCompare(payload);
    const inScopeRoots = roots.filter((r) => {
      if (r.implicitRelativeOnly) return false;
      const cwdInside = isWithinNormalizedDir(normalizePathForCompare(resolveRealOrParent(baseDir)), r.compareRealRoot);
      return cwdInside || comparePayload.includes(r.compareRealRoot) || comparePayload.includes(r.compareRawRoot);
    });
    if (inScopeRoots.length === 0) return;

    const scrubbed = payload.replace(HOME_DOT_TIDEHAND_RE, '__HOME_DOT_TIDEHAND__');
    const mentionsDotTidehand = RELATIVE_DOT_TIDEHAND_RE.test(scrubbed);
    for (const root of inScopeRoots) {
      if (mentionsDotTidehand) {
        const isConfig = /project\.json|automations\.json/i.test(scrubbed);
        recordHit({
          kind: isConfig ? 'project_config' : 'project_metadata',
          action: 'unverified',
          projectRoot: root.realRoot,
          projectId: root.projectId,
          projectName: root.projectName,
          relPath: isConfig ? `${PROJECT_METADATA_DIR}/project.json` : PROJECT_METADATA_DIR,
        });
      }
      for (const dir of root.immutableDirs) {
        const escaped = dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (new RegExp(`(?:^|[\\s"'=\`(/,\\\\])${escaped}(?:$|[\\s"'=\`)/,\\\\])`, 'i').test(payload)) {
          recordHit({
            kind: 'immutable_dir',
            action: 'unverified',
            projectRoot: root.realRoot,
            projectId: root.projectId,
            projectName: root.projectName,
            relPath: dir,
            matchedImmutableDir: dir,
          });
        }
      }
    }
  };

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
  let pendingRedir: 'out' | 'in' | null = null;
  let segmentHasHeredoc = false;
  let anyPipelineExec = false;
  let anyNonNullOutputRedir = false;

  const mergeReport = (child: ShellProjectProtectionReport) => {
    for (const hit of child.hits) recordHit(hit);
  };

  const inspectWordSubstitutions = (rawWord: string, baseDir: string) => {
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
            relPath: PROJECT_METADATA_DIR,
          });
        }
      }
    }
    for (const sub of subs.substitutions) {
      if (depth >= MAX_GUARD_DEPTH) {
        inspectInlinePayloadForProjectPaths(sub, baseDir);
        continue;
      }
      mergeReport(inspectShellProjectProtection(sub, baseDir, projectProtections, options, depth + 1, shellVars));
    }
  };

  const flushSegment = () => {
    if (segmentWords.length === 0 && segmentOutputRedirs.length === 0 && segmentInputRedirs.length === 0) {
      pendingRedir = null;
      segmentHasHeredoc = false;
      return;
    }

    const baseDir = trackedCwd;
    const rawValues = segmentWords.map((w) => w.value);
    const hasSub =
      segmentWords.some((w) => w.hasSubstitution) ||
      segmentOutputRedirs.some((w) => w.hasSubstitution) ||
      segmentInputRedirs.some((w) => w.hasSubstitution);

    for (const tok of [...segmentWords, ...segmentOutputRedirs, ...segmentInputRedirs]) {
      if (tok.hasSubstitution) inspectWordSubstitutions(tok.value, baseDir);
    }

    // Check output redirections (always `write` except `/dev/null`).
    for (const out of segmentOutputRedirs) {
      const expanded = expandHomeAndVars(out.value, home, shellVars);
      if (expanded !== '/dev/null' && expanded !== '/dev/stdout' && expanded !== '/dev/stderr') {
        anyNonNullOutputRedir = true;
      }
      matchPathAgainstRoots(out.value, expanded, baseDir, 'write', { allowGlobMatch: true });
    }

    // Record shell variable assignments before unwrapping command.
    let assignEnd = 0;
    while (assignEnd < rawValues.length && SHELL_VAR_ASSIGN_RE.test(rawValues[assignEnd]!)) {
      assignEnd += 1;
    }
    if (assignEnd > 0) {
      const isPureAssignment = assignEnd === rawValues.length;
      for (let i = 0; i < assignEnd; i += 1) {
        const m = SHELL_VAR_ASSIGN_RE.exec(rawValues[i]!)!;
        const expandedVal = expandHomeAndVars(m[2]!, home, shellVars);
        if (isPureAssignment) {
          shellVars.set(m[1]!, expandedVal);
        }
      }
      if (isPureAssignment) {
        segmentWords = [];
        segmentOutputRedirs = [];
        segmentInputRedirs = [];
        pendingRedir = null;
        segmentHasHeredoc = false;
        return;
      }
    }

    const { bin, args } = unwrapCommand(rawValues);
    const expandedArgs = args.map((arg) => expandHomeAndVars(arg, home, shellVars));
    parsedSegments.push({
      bin,
      args: expandedArgs,
      rawWords: rawValues,
      inputRedirections: segmentInputRedirs.map((r) => expandHomeAndVars(r.value, home, shellVars)),
      outputRedirections: segmentOutputRedirs.map((r) => expandHomeAndVars(r.value, home, shellVars)),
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
      segmentWords = [];
      segmentOutputRedirs = [];
      segmentInputRedirs = [];
      pendingRedir = null;
      segmentHasHeredoc = false;
      return;
    }

    if (PIPELINE_EXEC_BINS.has(bin)) {
      anyPipelineExec = true;
    }

    const binOnlyReadsOperands =
      !hasSub &&
      !segmentHasHeredoc &&
      !segmentWords.some((w) => hasComplexParamExpansion(w.value)) &&
      isSegmentStrictlyReadOnlyBin(bin, expandedArgs);

    for (const inp of segmentInputRedirs) {
      const expanded = expandHomeAndVars(inp.value, home, shellVars);
      matchPathAgainstRoots(inp.value, expanded, baseDir, binOnlyReadsOperands ? 'read' : 'unverified');
    }

    if (bin === 'cd') {
      const targetArg = expandedArgs.find((a) => !a.startsWith('-'));
      trackedCwd = !targetArg ? home : isAbsolute(targetArg) ? resolve(targetArg) : resolve(baseDir, targetArg);
      segmentWords = [];
      segmentOutputRedirs = [];
      segmentInputRedirs = [];
      pendingRedir = null;
      segmentHasHeredoc = false;
      return;
    }

    // Recurse into nested `sh -c` / `bash -c` payloads.
    if (NESTED_SHELL_BINS.has(bin)) {
      const cIdx = expandedArgs.findIndex((a) => a === '-c' || /^-[a-zA-Z]*c$/.test(a));
      const inner = cIdx >= 0 ? expandedArgs[cIdx + 1] : undefined;
      if (inner !== undefined) {
        if (depth >= MAX_GUARD_DEPTH) {
          inspectInlinePayloadForProjectPaths(inner, baseDir);
        } else {
          mergeReport(inspectShellProjectProtection(inner, baseDir, projectProtections, options, depth + 1, shellVars));
        }
      }
    }

    // Inspect inline script/eval payloads (e.g. `python3 -c "open('.tidehand/project.json','w')..."`).
    const normScriptBin = normalizeScriptBin(bin);
    if (SCRIPT_EVAL_BINS.has(normScriptBin)) {
      inspectInlinePayloadForProjectPaths(expandedArgs.join(' '), baseDir);
    }

    // If the working directory itself is inside a protected project directory, record the segment action on `baseDir`.
    matchPathAgainstRoots(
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
      for (let i = 0; i < args.length; i += 1) {
        const raw = args[i]!;
        if (raw.startsWith('-')) continue;
        matchPathAgainstRoots(raw, expandedArgs[i]!, baseDir, 'delete', {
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
        matchPathAgainstRoots(src, src, baseDir, sourceAction, {
          checkAncestorDeletion: removesSource,
          allowGlobMatch: removesSource || bin === 'ln',
        });
      }
      for (const dest of destinations) {
        matchPathAgainstRoots(dest, dest, baseDir, 'write', { allowGlobMatch: true });
      }
    } else if (bin === 'dd') {
      for (const arg of expandedArgs) {
        const ofMatch = DD_OF_RE.exec(arg);
        if (ofMatch?.[1]) {
          matchPathAgainstRoots(ofMatch[1], ofMatch[1], baseDir, 'write', { allowGlobMatch: true });
          continue;
        }
        const ifMatch = DD_IF_RE.exec(arg);
        if (ifMatch?.[1]) {
          matchPathAgainstRoots(ifMatch[1], ifMatch[1], baseDir, 'read');
        }
      }
    } else if (bin === 'find') {
      const hasDelete = expandedArgs.includes('-delete');
      const execIdx = expandedArgs.findIndex((a) => a === '-exec' || a === '-execdir' || a === '-ok' || a === '-okdir');
      const execBin = execIdx >= 0 ? (expandedArgs[execIdx + 1] ?? '') : '';
      const isDeleteFind = hasDelete || DELETE_BINS.has(posix.basename(execBin));
      const findAction: ProjectProtectedAction = binOnlyReadsOperands ? 'read' : isDeleteFind ? 'delete' : 'unverified';
      for (let i = 0; i < args.length; i += 1) {
        const raw = args[i]!;
        if (raw.startsWith('-') || raw === '!' || raw === '(' || raw === ')') break;
        matchPathAgainstRoots(raw, expandedArgs[i]!, baseDir, findAction, {
          checkAncestorDeletion: isDeleteFind,
          allowGlobMatch: !binOnlyReadsOperands,
        });
      }
    } else if (bin === 'sed' && !binOnlyReadsOperands) {
      for (let i = 0; i < args.length; i += 1) {
        const raw = args[i]!;
        if (raw.startsWith('-')) continue;
        matchPathAgainstRoots(raw, expandedArgs[i]!, baseDir, 'write', { allowGlobMatch: true });
      }
    } else {
      const defaultAction: ProjectProtectedAction = binOnlyReadsOperands
        ? 'read'
        : MUTATING_FS_BINS.has(bin)
          ? 'write'
          : 'unverified';
      for (let i = 0; i < args.length; i += 1) {
        const raw = args[i]!;
        if (raw.startsWith('-')) continue;
        matchPathAgainstRoots(raw, expandedArgs[i]!, baseDir, defaultAction, {
          allowGlobMatch: !binOnlyReadsOperands,
        });
      }
    }

    segmentWords = [];
    segmentOutputRedirs = [];
    segmentInputRedirs = [];
    pendingRedir = null;
    segmentHasHeredoc = false;
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok.kind === 'op') {
      if (isSegmentSeparator(tok.value)) {
        flushSegment();
      } else if (isHeredocOp(tok.value)) {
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
  flushSegment();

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

/**
 * Determines whether a run qualifies for zero-approval read-only shell access to
 * real `<projectRoot>/.tidehand/**` metadata under interactive Owner `trusted` mode.
 * Shared / non-owner-owned / scheduled sessions, excluded-subdir scopes, ephemeral
 * subagents, delegation wakeups, and all non-interactive / non-`trusted` runs stay gated.
 */
export function canAllowInteractiveOwnerProjectMetadataRead(params: {
  interactiveTrustedOwner: boolean;
  explicitNetworkRequested?: boolean;
  excludedSubdirs?: readonly string[];
  origin?: Record<string, unknown>;
  session?: { visibility?: string; ownerPrincipalId?: string; purpose?: string };
}): boolean {
  if (!params.interactiveTrustedOwner) return false;
  if (params.explicitNetworkRequested === true) return false;
  if (params.excludedSubdirs && params.excludedSubdirs.length > 0) return false;
  const rawPrincipalId = typeof params.origin?.principalId === 'string' ? params.origin.principalId.trim() : undefined;
  if (rawPrincipalId && rawPrincipalId !== 'owner') return false;
  if (params.origin?.ephemeralSubagent === true) return false;
  if (params.origin?.delegationWakeup === true) return false;
  if (params.session) {
    if (params.session.visibility === 'shared') return false;
    if (params.session.ownerPrincipalId && params.session.ownerPrincipalId !== 'owner') return false;
    if (params.session.purpose === 'schedule') return false;
  }
  return true;
}

/**
 * Projects matched project-protected hits into concise, ACL-safe card target summaries
 * (`projectName` + `relPath`). For non-owner callers, hits from projects without an
 * explicit non-`none` grant are omitted to preserve zero path/name leakage.
 */
export function buildVisibleProjectProtectedTargets(
  report: ShellProjectProtectionReport | undefined,
  options: {
    nonOwner: boolean;
    canSeeProjectId?: (projectId: string) => boolean;
  },
): ProjectProtectedTargetSummary[] | undefined {
  if (!report || report.hits.length === 0) return undefined;
  const relevant = report.hasMutationOrUnverified
    ? report.hits.filter((h) => h.action !== 'read')
    : report.hits.filter((h) => h.kind !== 'immutable_dir' && h.action === 'read');
  if (relevant.length === 0) return undefined;

  const out: ProjectProtectedTargetSummary[] = [];
  const seen = new Set<string>();
  for (const hit of relevant) {
    if (options.nonOwner) {
      if (!hit.projectId || !options.canSeeProjectId?.(hit.projectId)) continue;
    }
    const relPath = hit.relPath || hit.matchedImmutableDir || PROJECT_METADATA_DIR;
    const projectName = hit.projectName?.trim() || undefined;
    const key = `${projectName ?? ''}::${relPath.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...(projectName ? { projectName } : {}), relPath });
    if (out.length >= 4) break;
  }
  return out.length > 0 ? out : undefined;
}
