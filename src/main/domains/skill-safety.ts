import { lstatSync } from 'node:fs';
import { extname, join } from 'node:path';
import type { SkillAccessMode } from '@tidehand/remote-protocol';
import { listSkillCompanionFiles, isWorkspaceSkillId } from './skill-files';

const EXECUTABLE_SKILL_EXTENSIONS = new Set([
  '.sh',
  '.bash',
  '.zsh',
  '.fish',
  '.py',
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.mts',
  '.cts',
  '.rb',
  '.pl',
  '.php',
  '.ps1',
  '.bat',
  '.cmd',
  '.command',
  '.scpt',
  '.applescript',
  '.exe',
  '.bin',
]);

/**
 * Checks whether a companion file inside a skill directory is executable
 * (located under `scripts/`, carries an executable script extension, or has POSIX +x mode).
 */
export function isExecutableSkillCompanion(skillRoot: string, relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const segments = normalized.toLowerCase().split('/');
  if (segments.includes('scripts')) return true;
  const ext = extname(normalized).toLowerCase();
  if (ext && EXECUTABLE_SKILL_EXTENSIONS.has(ext)) return true;
  try {
    const stat = lstatSync(join(skillRoot, relPath));
    if (stat.isSymbolicLink()) return true;
    if (stat.isFile() && (stat.mode & 0o111) !== 0) return true;
  } catch {
    // Fail closed if companion metadata cannot be inspected.
    return true;
  }
  return false;
}

/**
 * Determines whether a skill is safe to expose to a non-owner principal under
 * `skillAccess === 'bound_safe'`: must not be a workspace skill and must contain
 * zero executable companion files.
 */
export function isSafeSkillForNonOwner(skillId: string, skillRoot: string): boolean {
  if (isWorkspaceSkillId(skillId)) return false;
  try {
    const companions = listSkillCompanionFiles(skillRoot);
    return !companions.some((filePath) => isExecutableSkillCompanion(skillRoot, filePath));
  } catch {
    // Fail closed if skill directory cannot be scanned safely.
    return false;
  }
}

/**
 * Evaluates whether a non-owner principal with `skillAccess` may read a given skill
 * on the target executor.
 */
export function isNonOwnerSkillPermitted(params: {
  skillAccess: SkillAccessMode;
  skillId: string;
  skillRoot: string;
  isSystem: boolean;
  isWorkspace: boolean;
  isWorkspaceTrusted: boolean;
  isExplicitlyBound: boolean;
}): boolean {
  const { skillAccess, skillId, skillRoot, isSystem, isWorkspace, isWorkspaceTrusted, isExplicitlyBound } = params;
  if (skillAccess === 'none') return false;
  if (isSystem) return true;
  if (isWorkspace) {
    return skillAccess === 'bound_all' && isWorkspaceTrusted;
  }
  if (!isExplicitlyBound) return false;
  if (skillAccess === 'bound_all') return true;
  return isSafeSkillForNonOwner(skillId, skillRoot);
}

export function filterExecutorSkillListForNonOwner<
  TGlobal extends { id: string; root?: string; path?: string; bindings?: Array<{ kind: string; id: string }> },
  TWorkspace extends { id: string; root?: string; path?: string },
  TSystem,
>(params: {
  skillAccess: SkillAccessMode;
  executor: { kind: string; id: string };
  globalSkills: TGlobal[];
  workspaceSkills: TWorkspace[];
  systemSkills: TSystem[];
  workspaceTrusted: boolean;
}) {
  const { skillAccess, executor, globalSkills, workspaceSkills, systemSkills, workspaceTrusted } = params;
  if (skillAccess === 'none') {
    return { globalSkills: [], workspaceSkills: [], systemSkills: [], workspaceTrusted: false, workspaceSkillCount: 0 };
  }
  const stripPaths = <T extends { root?: string; path?: string }>(item: T) => {
    const { root: _r, path: _p, ...rest } = item;
    return rest;
  };
  const filteredGlobal = globalSkills
    .filter((skill) => {
      const bound = (skill.bindings ?? []).some((b) => b.kind === executor.kind && b.id === executor.id);
      if (!bound) return false;
      return skillAccess === 'bound_all' || isSafeSkillForNonOwner(skill.id, skill.root ?? '');
    })
    .map(stripPaths);
  const filteredWorkspace = skillAccess === 'bound_all' && workspaceTrusted ? workspaceSkills.map(stripPaths) : [];
  return {
    globalSkills: filteredGlobal,
    workspaceSkills: filteredWorkspace,
    systemSkills,
    workspaceTrusted: skillAccess === 'bound_all' ? workspaceTrusted : false,
    workspaceSkillCount: filteredWorkspace.length,
  };
}

export function resolveNonOwnerSkillCandidates<
  TSkill extends { id: string; root: string },
  TPin extends { skillId: string },
  TWs,
>(params: {
  nonOwner: boolean;
  isGroupChannel: boolean;
  skillAccess: SkillAccessMode;
  executor: { kind: string; id: string };
  bindings: ReadonlyArray<{ skillId: string; executor: { kind: string; id: string } }>;
  workspaceTrusted: boolean;
  requiredPins: TPin[];
  activeSkills: TSkill[];
  workspaceSkills: TWs[];
}) {
  const hideSkills = params.isGroupChannel || (params.nonOwner && params.skillAccess === 'none');
  if (hideSkills) {
    return {
      hideSkills: true,
      requiredPins: [] as TPin[],
      catalogCandidates: [] as TSkill[],
      workspaceCandidates: [] as TWs[],
    };
  }
  if (!params.nonOwner) {
    const reqIds = new Set(params.requiredPins.map((p) => p.skillId));
    return {
      hideSkills: false,
      requiredPins: params.requiredPins,
      catalogCandidates: params.activeSkills.filter((r) => !reqIds.has(r.id)),
      workspaceCandidates: params.workspaceSkills,
    };
  }
  const boundIds = new Set(
    params.bindings
      .filter((b) => b.executor.kind === params.executor.kind && b.executor.id === params.executor.id)
      .map((b) => b.skillId),
  );
  const rootById = new Map(params.activeSkills.map((s) => [s.id, s.root]));
  const requiredPins = params.requiredPins.filter((p) => {
    if (!boundIds.has(p.skillId)) return false;
    if (params.skillAccess === 'bound_all') return true;
    const root = rootById.get(p.skillId);
    return Boolean(root && isSafeSkillForNonOwner(p.skillId, root));
  });
  const reqIds = new Set(requiredPins.map((p) => p.skillId));
  const catalogCandidates = params.activeSkills.filter(
    (r) =>
      !reqIds.has(r.id) &&
      boundIds.has(r.id) &&
      (params.skillAccess === 'bound_all' || isSafeSkillForNonOwner(r.id, r.root)),
  );
  const workspaceCandidates =
    params.skillAccess === 'bound_all' && params.workspaceTrusted ? params.workspaceSkills : [];
  return { hideSkills: false, requiredPins, catalogCandidates, workspaceCandidates };
}

export function checkNonOwnerReadSkillAccess(params: {
  skillAccess: SkillAccessMode;
  skillId: string;
  skillRoot: string;
  isSystem: boolean;
  isWorkspace: boolean;
  isWorkspaceTrusted: boolean;
  hasExplicitBinding: boolean;
}): boolean {
  return isNonOwnerSkillPermitted({
    skillAccess: params.skillAccess,
    skillId: params.skillId,
    skillRoot: params.skillRoot,
    isSystem: params.isSystem,
    isWorkspace: params.isWorkspace,
    isWorkspaceTrusted: params.isWorkspaceTrusted,
    isExplicitlyBound: params.hasExplicitBinding,
  });
}

export function assertNonOwnerSkillReadable(params: {
  skillAccess: SkillAccessMode;
  skillId: string;
  skillRoot: string;
  isSystem: boolean;
  isWorkspace: boolean;
  isWorkspaceTrusted: boolean;
  hasExplicitBinding: boolean;
  toolName: string;
  onDeny: () => never;
}): void {
  if (!checkNonOwnerReadSkillAccess(params)) {
    params.onDeny();
  }
}

export function guardNonOwnerSkillToolRead(params: {
  nonOwnerRun: boolean;
  isGroupChannel: boolean;
  skillAccess: SkillAccessMode;
  skillId: string;
  skillRoot: string;
  isSystem: boolean;
  isWorkspace: boolean;
  isWorkspaceTrusted: boolean;
  hasExplicitBinding: boolean;
  deny: () => never;
}): void {
  if (params.isGroupChannel || (params.nonOwnerRun && params.skillAccess === 'none')) {
    params.deny();
  }
  if (!params.nonOwnerRun) return;
  if (
    !isNonOwnerSkillPermitted({
      skillAccess: params.skillAccess,
      skillId: params.skillId,
      skillRoot: params.skillRoot,
      isSystem: params.isSystem,
      isWorkspace: params.isWorkspace,
      isWorkspaceTrusted: params.isWorkspaceTrusted,
      isExplicitlyBound: params.hasExplicitBinding,
    })
  ) {
    params.deny();
  }
}

export function resolveNonOwnerOriginPrincipalId(origin: unknown): string {
  const pid =
    origin && typeof origin === 'object' && typeof (origin as { principalId?: unknown }).principalId === 'string'
      ? (origin as { principalId: string }).principalId.trim()
      : '';
  return pid && pid !== 'owner' ? pid : '';
}

export function enforceNonOwnerSkillRead(params: {
  store: { get<T extends { id: string }>(table: string, id: string): T | undefined };
  capabilityRefsTable: string;
  nonOwnerRun: boolean;
  isGroupChannel: boolean;
  skillAccess: SkillAccessMode;
  executor: { kind: string; id: string };
  skillId: string;
  skillRoot: string;
  isSystem: boolean;
  isWorkspace: boolean;
  isWorkspaceTrusted: boolean;
  deny: () => never;
}): void {
  const hasExplicitBinding = Boolean(
    !params.isSystem &&
      !params.isWorkspace &&
      params.store.get(params.capabilityRefsTable, `${params.skillId}:${params.executor.kind}:${params.executor.id}`),
  );
  guardNonOwnerSkillToolRead({ ...params, hasExplicitBinding });
}

export function buildExecutorSkillListResponse<
  TGlobal extends { id: string; root?: string; path?: string; bindings?: Array<{ kind: string; id: string }> },
  TWorkspace extends { id: string; root?: string; path?: string },
  TSystem,
>(params: {
  origin: unknown;
  resolveSkillAccess: (pid: string) => SkillAccessMode;
  executor: { kind: string; id: string };
  globalSkills: TGlobal[];
  workspaceSkills: TWorkspace[];
  systemSkills: TSystem[];
  workspacePath?: string;
  workspaceTrusted: boolean;
}) {
  const pid = resolveNonOwnerOriginPrincipalId(params.origin);
  if (pid) {
    return filterExecutorSkillListForNonOwner({
      skillAccess: params.resolveSkillAccess(pid),
      executor: params.executor,
      globalSkills: params.globalSkills,
      workspaceSkills: params.workspaceSkills,
      systemSkills: params.systemSkills,
      workspaceTrusted: params.workspaceTrusted,
    });
  }
  return {
    globalSkills: params.globalSkills,
    workspaceSkills: params.workspaceSkills,
    systemSkills: params.systemSkills,
    workspaceTrusted: params.workspaceTrusted,
    ...(params.workspacePath ? { workspacePath: params.workspacePath } : {}),
    workspaceSkillCount: params.workspaceSkills.length,
  };
}

export function buildExecutorSkillEntries<
  TGlobal extends { id: string; root?: string; path?: string; bindings?: Array<{ kind: string; id: string }> },
  TWorkspace extends { id: string; root?: string; path?: string },
  TSystem extends { id: string },
>(params: {
  origin: unknown;
  resolveSkillAccess: (pid: string) => SkillAccessMode;
  executor: { kind: string; id: string };
  isOptedOut: (skillId: string) => boolean;
  globalRows: TGlobal[];
  workspaceRows: TWorkspace[];
  systemRows: TSystem[];
  workspacePath?: string;
  workspaceTrusted: boolean;
}) {
  const globalSkills = params.globalRows.map((skill) => ({ ...skill, active: !params.isOptedOut(skill.id) }));
  const workspaceSkills = params.workspaceRows.map((entry) => ({
    ...entry,
    enabled: true,
    status: 'ready',
    readonly: true,
    active: !params.isOptedOut(entry.id),
  }));
  const systemSkills = params.systemRows.map((entry) => ({
    ...entry,
    version: 1,
    active: !params.isOptedOut(entry.id),
  }));
  return buildExecutorSkillListResponse({
    origin: params.origin,
    resolveSkillAccess: params.resolveSkillAccess,
    executor: params.executor,
    globalSkills,
    workspaceSkills,
    systemSkills,
    workspacePath: params.workspacePath,
    workspaceTrusted: params.workspaceTrusted,
  });
}
