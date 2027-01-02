import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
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

export interface ResolvedProjectRoot {
  readonly rawRoot: string;
  readonly realRoot: string;
  readonly compareRealRoot: string;
  readonly compareRawRoot: string;
  readonly compareAliases: readonly string[];
  readonly projectId?: string;
  readonly projectName?: string;
  readonly immutableDirs: readonly string[];
  readonly implicitRelativeOnly: boolean;
}

export const SHELL_VAR_ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;
export const FLAG_VALUE_ASSIGN_RE = /^(--?[A-Za-z0-9_-]+)=(.+)$/s;
export const RELATIVE_DOT_TIDEHAND_RE = /(?:^|[\s"'`=(/,\\])(?:\.\/)?\.tidehand(?:$|[\s"'`)/,\\])/i;
export const HOME_DOT_TIDEHAND_RE = /(?:~|\$\{?HOME\}?)[\\/]\.tidehand(?:$|[\s"'`)/,\\])/i;

const GLOB_REGEX_META_CHARS: ReadonlySet<string> = new Set(['.', '+', '^', '$', '{', '}', '(', ')', '|', '\\', ']']);
const INLINE_ABS_PATH_RE = /['"`]((?:\/|~\/)[^'"`\n\r]+)['"`]/g;

export function isWithinNormalizedDir(compareCandidate: string, compareDir: string): boolean {
  if (compareCandidate === compareDir) return true;
  const prefix = compareDir.endsWith(sep) ? compareDir : `${compareDir}${sep}`;
  return compareCandidate.startsWith(prefix);
}

export function expandHomeAndVars(token: string, home: string, shellVars: ReadonlyMap<string, string>): string {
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

export function isExplicitHomePath(raw: string): boolean {
  return raw === '~' || raw.startsWith('~/') || raw.startsWith('$HOME') || raw.startsWith('$' + '{HOME}');
}

export function hasComplexParamExpansion(raw: string): boolean {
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

export function globMatchesLiteral(pattern: string, target: string): boolean {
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

function segmentMatchesLiteralOrGlob(candidateSeg: string, literalSeg: string): boolean {
  if (candidateSeg.toLowerCase() === literalSeg.toLowerCase()) return true;
  return globMatchesLiteral(candidateSeg, literalSeg);
}

export function classifyMetadataKind(relPosix: string): 'project_config' | 'project_memory' | 'project_metadata' {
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

export function actionSeverity(action: ProjectProtectedAction): number {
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

export function reasonCodeForHit(hit: ProjectProtectedHit): { mutation?: string; read?: string } {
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

function buildCompareAliases(rawRoot: string, realRoot: string): string[] {
  const aliases = new Set<string>([normalizePathForCompare(rawRoot), normalizePathForCompare(realRoot)]);
  // On macOS, `/var`, `/tmp`, and `/etc` symlink to `/private/...`; match both spellings in inline scripts.
  if (process.platform === 'darwin') {
    for (const p of [rawRoot, realRoot]) {
      if (p.startsWith('/private/')) {
        aliases.add(normalizePathForCompare(p.slice('/private'.length)));
      }
    }
  }
  return [...aliases];
}

export function resolveProtectionRoots(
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
        compareAliases: buildCompareAliases(rawRoot, realRoot),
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
      compareAliases: buildCompareAliases(implicitBase, realRoot),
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

/**
 * Merges configured active project roots with an optional fallback check on `cwd`
 * (only when `cwd` holds a `.tidehand/project.json` manifest, `immutableDirs`, or
 * an explicit non-home write target) so plain `$HOME` directories never misclassify `~/.tidehand`.
 */
export function resolveEffectiveProjectProtections(
  configured: readonly ProjectProtectionRoot[] | undefined,
  cwd: string,
  includeNonHomeCwdForWrite: boolean,
): ProjectProtectionRoot[] {
  const effective: ProjectProtectionRoot[] = [...(configured ?? [])];
  const compareCwd = normalizePathForCompare(resolveRealOrParent(cwd));
  const alreadyCovered = effective.some((p) =>
    isWithinNormalizedDir(compareCwd, normalizePathForCompare(resolveRealOrParent(p.rootPath))),
  );
  if (alreadyCovered) return effective;
  const cwdImmutable = readProjectImmutableDirsSync(cwd);
  const cwdHasManifest = existsSync(join(cwd, PROJECT_METADATA_DIR, PROJECT_MANIFEST_FILE));
  const cwdIsHome = compareCwd === normalizePathForCompare(resolveRealOrParent(homedir()));
  if (cwdImmutable.length > 0 || cwdHasManifest || (includeNonHomeCwdForWrite && !cwdIsHome)) {
    effective.push({ rootPath: cwd, ...(cwdImmutable.length > 0 ? { immutableDirs: cwdImmutable } : {}) });
  }
  return effective;
}

function matchGlobCandidateAgainstRoot(
  relPosix: string,
  root: ResolvedProjectRoot,
  action: ProjectProtectedAction,
  checkAncestorDeletion: boolean,
  recordHit: (hit: ProjectProtectedHit) => void,
): void {
  const candSegs = relPosix.split('/').filter(Boolean);
  if (candSegs.length === 0) return;

  // Match any path segment that matches `.tidehand` literally or via glob (e.g. `.tide*`, `.tide*/project.json`).
  for (let i = 0; i < candSegs.length; i += 1) {
    if (segmentMatchesLiteralOrGlob(candSegs[i]!, PROJECT_METADATA_DIR)) {
      const normalizedRel = [...candSegs.slice(0, i), PROJECT_METADATA_DIR, ...candSegs.slice(i + 1)].join('/');
      recordHit({
        kind: classifyMetadataKind(normalizedRel),
        action,
        projectRoot: root.realRoot,
        projectId: root.projectId,
        projectName: root.projectName,
        relPath: normalizedRel,
      });
      break;
    }
  }

  // Match single-segment and multi-segment `immutableDirs` (e.g. `04-Re*/report.md`, `docs/nested-*`).
  for (const dir of root.immutableDirs) {
    const immSegs = dir.split('/').filter(Boolean);
    if (immSegs.length === 0) continue;
    const compareLen = checkAncestorDeletion ? Math.min(candSegs.length, immSegs.length) : immSegs.length;
    if (candSegs.length < compareLen) continue;
    let allMatch = true;
    for (let i = 0; i < compareLen; i += 1) {
      if (!segmentMatchesLiteralOrGlob(candSegs[i]!, immSegs[i]!)) {
        allMatch = false;
        break;
      }
    }
    if (allMatch) {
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

export function matchPathTokenAgainstRoots(params: {
  rawToken: string;
  expandedToken: string;
  baseDir: string;
  action: ProjectProtectedAction;
  roots: readonly ResolvedProjectRoot[];
  recordHit: (hit: ProjectProtectedHit) => void;
  checkAncestorDeletion?: boolean;
  allowGlobMatch?: boolean;
}): void {
  const { rawToken, expandedToken, baseDir, action, roots, recordHit, checkAncestorDeletion, allowGlobMatch } = params;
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
    matchPathTokenAgainstRoots({ ...params, expandedToken: flagAssign[2]! });
    return;
  }
  const varAssign = SHELL_VAR_ASSIGN_RE.exec(expandedToken);
  if (varAssign) {
    matchPathTokenAgainstRoots({ ...params, expandedToken: varAssign[2]! });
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
    let firstInsideRelPosix: string | undefined;
    for (const cand of candidates) {
      const compareCand = normalizePathForCompare(cand);
      const insideReal = isWithinNormalizedDir(compareCand, root.compareRealRoot);
      const insideRaw = isWithinNormalizedDir(compareCand, root.compareRawRoot);
      if (!insideReal && !insideRaw) continue;

      const baseForRel = insideReal ? root.realRoot : root.rawRoot;
      const relNative = relative(baseForRel, cand);
      const relPosix = relNative ? relNative.split(sep).join('/') : '';
      if (firstInsideRelPosix === undefined) firstInsideRelPosix = relPosix;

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

      if (checkAncestorDeletion && relPosix === '' && !root.implicitRelativeOnly) {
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
        if (checkAncestorDeletion) {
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

    // Multi-segment glob matching for wildcards in any segment (e.g. `.tide*/project.json`, `04-Re*/report.md`, `docs/nested-*`).
    if (!matched && allowGlobMatch && /[*?[\]]/.test(expandedToken) && !root.implicitRelativeOnly) {
      let relForGlob = firstInsideRelPosix;
      if (relForGlob === undefined) {
        // Resolve the longest existing non-glob ancestor prefix so symlinked roots still match.
        let probe = absCandidate;
        const tailSegs: string[] = [];
        while (probe && probe !== dirname(probe) && /[*?[\]]/.test(probe)) {
          tailSegs.unshift(probe.slice(dirname(probe).length).replace(/^[/\\]+/, ''));
          probe = dirname(probe);
        }
        const resolvedBase = resolveRealOrParent(probe);
        const compareBase = normalizePathForCompare(resolvedBase);
        if (isWithinNormalizedDir(compareBase, root.compareRealRoot)) {
          const baseRel = relative(root.realRoot, resolvedBase).split(sep).filter(Boolean);
          relForGlob = [...baseRel, ...tailSegs].join('/');
        }
      }
      if (relForGlob) {
        matchGlobCandidateAgainstRoot(relForGlob, root, action, checkAncestorDeletion === true, recordHit);
      }
    }
  }
}

export function inspectInlinePayloadAgainstRoots(params: {
  payload: string;
  baseDir: string;
  roots: readonly ResolvedProjectRoot[];
  recordHit: (hit: ProjectProtectedHit) => void;
}): void {
  const { payload, baseDir, roots, recordHit } = params;
  if (!payload.trim()) return;

  const home = homedir();
  const comparePayload = normalizePathForCompare(payload);
  const compareBaseDir = normalizePathForCompare(resolveRealOrParent(baseDir));

  // Extract quoted absolute / home paths from inline script literals and resolve them strictly against project roots
  // (catches macOS `/var/...` vs `/private/var/...` and symlink aliases across workspaces).
  INLINE_ABS_PATH_RE.lastIndex = 0;
  let pathMatch: RegExpExecArray | null = INLINE_ABS_PATH_RE.exec(payload);
  while (pathMatch !== null) {
    const rawLiteral = pathMatch[1]!;
    const expanded = rawLiteral.startsWith('~/') ? resolve(home, rawLiteral.slice(2)) : rawLiteral;
    matchPathTokenAgainstRoots({
      rawToken: rawLiteral,
      expandedToken: expanded,
      baseDir,
      action: 'unverified',
      roots,
      recordHit,
      allowGlobMatch: true,
    });
    pathMatch = INLINE_ABS_PATH_RE.exec(payload);
  }

  const inScopeRoots = roots.filter((r) => {
    if (r.implicitRelativeOnly) return false;
    const cwdInside = isWithinNormalizedDir(compareBaseDir, r.compareRealRoot);
    return cwdInside || r.compareAliases.some((alias) => comparePayload.includes(alias));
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
}

/**
 * Determines whether a run qualifies for zero-approval read-only shell access to
 * real `<projectRoot>/.tidehand/**` metadata under interactive Owner `trusted` mode.
 * Shared / non-owner-owned / scheduled sessions, excluded-subdir scopes, ephemeral
 * subagents, delegation wakeups, explicit network requests, and all non-interactive /
 * non-`trusted` runs stay gated.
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
