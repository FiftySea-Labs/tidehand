import { existsSync, mkdirSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type {
  BotGrantMode,
  GroupGrantMode,
  ProjectConversationMode,
  ProjectGrantMode,
  ProjectGrantScope,
} from '@tidehand/remote-protocol';
import { HostError, type Data, type Handlers, type Store } from '../../../shared/host';
import type { ProjectRecord } from '../../../shared/projects';
import { STORE_TABLES } from '../../../shared/store-tables';
import { isProjectMetadataRelPath, normalizeProjectRelPath } from '../../policy/project-scope';
import {
  isSensitiveCredentialPath,
  SENSITIVE_HOME_CREDENTIAL_DIRS,
  SENSITIVE_WORKSPACE_DIR_SEGMENTS,
} from '../../policy/sensitive-paths';
import { OWNER_PRINCIPAL_ID, type RemoteAclStore, type SavePrincipalInput } from '../../remote/acl';
import { optionalText, text } from '../common';
import { assertSafeDirectoryRootSync } from '../workspace/path-policy';
import type { ProjectRemovalTombstoneRecord } from '../../../shared/projects';
import { readProjectManifest } from './manifest';

const SENSITIVE_HOST_DIR_SEGMENTS_LOWER: ReadonlySet<string> = new Set([
  ...[...SENSITIVE_WORKSPACE_DIR_SEGMENTS].map((s) => s.toLowerCase()),
  '.npm',
  '.config',
  '.trash',
  'keychains',
]);

const SENSITIVE_RELATIVE_PREFIXES_LOWER: readonly string[] = [
  ...SENSITIVE_HOME_CREDENTIAL_DIRS.map((d) => d.replace(/\\/g, '/').toLowerCase()),
  'library/keychains',
  'library/application support',
  'library/cookies',
];

const MAX_HOST_DIR_ENTRIES = 200;
const MAX_EXCLUDED_SUBDIRS = 64;

export interface HostDirEntry {
  name: string;
  path: string;
  hasGit: boolean;
  isObsidian: boolean;
  alreadyBoundProjectId?: string;
  archivedProjectId?: string;
  archivedProjectName?: string;
  hasTidehandManifest?: boolean;
  manifestName?: string;
  manifestIcon?: string;
  manifestColor?: string;
  reclaimableConversationCount?: number;
  canBind: boolean;
}

export interface ProjectSharingMemberView {
  principalId: string;
  displayName: string;
  preset: string;
  version: number;
  mode: ProjectGrantMode;
  conversationMode: ProjectConversationMode;
  excludedSubdirs: string[];
  missingBoundExecutorsCount: number;
}

function normalizePathForCompare(p: string): string {
  const resolved = resolve(p);
  return process.platform === 'darwin' || process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isPathInsideOrEqual(candidate: string, ancestor: string): boolean {
  const normCand = normalizePathForCompare(candidate);
  const normAnc = normalizePathForCompare(ancestor);
  if (normCand === normAnc) return true;
  const rel = relative(normAnc, normCand);
  return Boolean(rel && !isAbsolute(rel) && !rel.startsWith('..') && !rel.startsWith(`..${sep}`) && rel !== '..');
}

function isSensitiveHostDir(realPath: string, homeReal: string, dataRootReal?: string): boolean {
  if (dataRootReal && isPathInsideOrEqual(realPath, dataRootReal)) return true;
  if (isSensitiveCredentialPath(realPath)) return true;

  // Check every path segment relative to homeReal (or full path if outside home) case-insensitively
  // so nested subdirectories like `~/.ssh/config.d` or `~/.config/gh` can never bypass basename checks.
  const relPosix = isPathInsideOrEqual(realPath, homeReal)
    ? relative(homeReal, realPath).replace(/\\/g, '/')
    : resolve(realPath).replace(/\\/g, '/');
  const relLower = relPosix.toLowerCase();

  for (const prefix of SENSITIVE_RELATIVE_PREFIXES_LOWER) {
    if (relLower === prefix || relLower.startsWith(`${prefix}/`)) return true;
  }
  for (const seg of relLower.split('/').filter(Boolean)) {
    if (SENSITIVE_HOST_DIR_SEGMENTS_LOWER.has(seg)) return true;
  }
  return false;
}

function canBindHostDir(realPath: string, homeReal: string, dataRoot?: string, dataRootReal?: string): boolean {
  if (normalizePathForCompare(realPath) === normalizePathForCompare(homeReal)) return false;
  if (isSensitiveHostDir(realPath, homeReal, dataRootReal)) return false;
  try {
    assertSafeDirectoryRootSync(realPath, {
      dataRoot,
      rejectRootAndHomeDirs: true,
      field: 'rootPath',
    });
    return true;
  } catch {
    return false;
  }
}

function normalizeExcludedSubdirs(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const clean = normalizeProjectRelPath(entry);
    if (!clean || clean.includes('..') || clean.includes('\0') || isProjectMetadataRelPath(clean)) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= MAX_EXCLUDED_SUBDIRS) break;
  }
  return out;
}

function executorGrantRank(grant: string | undefined): number {
  if (!grant || grant === 'none') return 0;
  if (grant === 'read_only') return 1;
  if (grant === 'chat_isolated') return 2;
  return 3; // chat_shared | dedicated
}

function requiredExecutorRank(mode: ProjectGrantMode): { rank: number; minMode: 'read_only' | 'chat_isolated' } {
  return mode === 'view_only' ? { rank: 1, minMode: 'read_only' } : { rank: 2, minMode: 'chat_isolated' };
}

function countMissingBoundExecutors(
  principal: ReturnType<RemoteAclStore['listPrincipals']>[number],
  project: ProjectRecord,
  mode: ProjectGrantMode,
): number {
  if (mode === 'none') return 0;
  const { rank: minRank } = requiredExecutorRank(mode);
  const boundBots = [...new Set([project.leadBotId, ...(project.memberBotIds ?? [])].filter(Boolean))];
  const boundGroups = project.groupChatIds ?? [];
  let missing = 0;
  for (const botId of boundBots) {
    if (executorGrantRank(principal.bots.grants[botId]) < minRank) missing += 1;
  }
  for (const groupId of boundGroups) {
    if (executorGrantRank(principal.groups?.grants?.[groupId]) < minRank) missing += 1;
  }
  return missing;
}

export function createProjectRemoteAdminHandlers(deps: {
  store: Store;
  aclStore: RemoteAclStore;
  dataRoot?: string;
  homeDirOverride?: string;
  getProject: (projectId: string) => ProjectRecord;
  assertOwnerDirectOrigin: (input: Data) => string;
  onAclChanged?: (principalId: string) => void;
  notify: () => void;
}): Handlers {
  const { store, aclStore, getProject, assertOwnerDirectOrigin, onAclChanged, notify } = deps;

  function resolveHomeReal(): string {
    const rawHome = deps.homeDirOverride ?? homedir();
    try {
      return realpathSync(rawHome);
    } catch {
      return resolve(rawHome);
    }
  }

  function resolveDataRootReal(): string | undefined {
    if (!deps.dataRoot) return undefined;
    try {
      return realpathSync(deps.dataRoot);
    } catch {
      return resolve(deps.dataRoot);
    }
  }

  function getAllowedBrowseRoots(homeReal: string): string[] {
    const roots = new Set<string>([homeReal]);
    for (const proj of store.list<ProjectRecord>(STORE_TABLES.projects)) {
      if (proj.archived || !proj.rootPath) continue;
      try {
        const parent = dirname(realpathSync(proj.rootPath));
        if (parent && parent !== '/' && parent !== dirname(parent)) {
          roots.add(parent);
        }
      } catch {
        // Ignore stale project paths.
      }
    }
    return [...roots];
  }

  function assertAllowedHostBrowsePath(rawPath: string, homeReal: string, dataRootReal?: string): string {
    const trimmed = rawPath.trim();
    if (!trimmed || trimmed.includes('\0')) {
      throw new HostError('INVALID_FIELD', { field: 'path' });
    }
    let realTarget: string;
    try {
      realTarget = realpathSync(trimmed);
    } catch {
      throw new HostError('FILE_NOT_FOUND', { path: trimmed });
    }
    let st: import('node:fs').Stats;
    try {
      st = statSync(realTarget);
    } catch {
      throw new HostError('FILE_NOT_FOUND', { path: trimmed });
    }
    if (!st.isDirectory()) {
      throw new HostError('INVALID_FIELD', { field: 'path', reason: 'Expected a directory path.' });
    }
    const allowedRoots = getAllowedBrowseRoots(homeReal);
    if (!allowedRoots.some((root) => isPathInsideOrEqual(realTarget, root))) {
      throw new HostError('FORBIDDEN', { reason: 'Directory browsing is restricted to user home roots.' });
    }
    if (isSensitiveHostDir(realTarget, homeReal, dataRootReal)) {
      throw new HostError('FORBIDDEN', { reason: 'Cannot browse sensitive or internal system directory.' });
    }
    return realTarget;
  }

  function boundProjectsByRealRoot(): {
    active: Map<string, string>;
    archived: Map<string, { id: string; name: string }>;
  } {
    const active = new Map<string, string>();
    const archived = new Map<string, { id: string; name: string }>();
    for (const proj of store.list<ProjectRecord>(STORE_TABLES.projects)) {
      if (!proj.rootPath) continue;
      let key: string;
      try {
        key = normalizePathForCompare(realpathSync(proj.rootPath));
      } catch {
        key = normalizePathForCompare(proj.rootPath);
      }
      if (proj.archived) {
        if (!archived.has(key)) archived.set(key, { id: proj.id, name: proj.name });
      } else {
        active.set(key, proj.id);
      }
    }
    return { active, archived };
  }

  return {
    'projects.hostDirs.list': (input) => {
      assertOwnerDirectOrigin(input);
      const homeReal = resolveHomeReal();
      const dataRootReal = resolveDataRootReal();
      const showHidden = input.showHidden === true;
      const requestedPath = optionalText(input.path, 'path', 1024);
      const currentPath = requestedPath ? assertAllowedHostBrowsePath(requestedPath, homeReal, dataRootReal) : homeReal;

      const boundMaps = boundProjectsByRealRoot();
      const allowedRoots = getAllowedBrowseRoots(homeReal);

      // Pre-index tombstones & orphaned conversation counts once outside the directory loop (O(1) per entry).
      const tombstoneRootByProjectId = new Map<string, string>();
      for (const tomb of store.list<ProjectRemovalTombstoneRecord>(STORE_TABLES.project_removal_tombstones)) {
        if (tomb.projectId && tomb.normalizedRootPath) {
          tombstoneRootByProjectId.set(tomb.projectId, tomb.normalizedRootPath);
        }
      }
      const reclaimableConvCountByRoot = new Map<string, number>();
      if (tombstoneRootByProjectId.size > 0) {
        for (const sess of store.list<{ id: string; projectId?: string }>(STORE_TABLES.bot_sessions)) {
          const rootKey = sess.projectId ? tombstoneRootByProjectId.get(sess.projectId) : undefined;
          if (rootKey) reclaimableConvCountByRoot.set(rootKey, (reclaimableConvCountByRoot.get(rootKey) ?? 0) + 1);
        }
        for (const gSess of store.list<{ id: string; projectId?: string }>(STORE_TABLES.group_sessions)) {
          const rootKey = gSess.projectId ? tombstoneRootByProjectId.get(gSess.projectId) : undefined;
          if (rootKey) reclaimableConvCountByRoot.set(rootKey, (reclaimableConvCountByRoot.get(rootKey) ?? 0) + 1);
        }
      }

      const quickNames = ['Documents', 'Desktop', 'Downloads', 'Projects', 'Developer'];
      const quickRoots: Array<{ name: string; path: string }> = [{ name: 'Home', path: homeReal }];
      for (const qn of quickNames) {
        const candidate = join(homeReal, qn);
        try {
          if (existsSync(candidate) && statSync(candidate).isDirectory()) {
            quickRoots.push({ name: qn, path: realpathSync(candidate) });
          }
        } catch {
          // Ignore unreadable quick directories.
        }
      }

      const rawEntries = readdirSync(currentPath, { withFileTypes: true });
      const entries: HostDirEntry[] = [];
      for (const dirent of rawEntries) {
        if (entries.length >= MAX_HOST_DIR_ENTRIES) break;
        if (!showHidden && dirent.name.startsWith('.')) continue;
        if (SENSITIVE_HOST_DIR_SEGMENTS_LOWER.has(dirent.name.toLowerCase())) continue;
        const full = join(currentPath, dirent.name);
        let realChild: string;
        try {
          realChild = realpathSync(full);
          if (!statSync(realChild).isDirectory()) continue;
        } catch {
          continue;
        }
        if (isSensitiveHostDir(realChild, homeReal, dataRootReal)) continue;
        if (!allowedRoots.some((root) => isPathInsideOrEqual(realChild, root))) continue;

        const normChild = normalizePathForCompare(realChild);
        const alreadyBoundProjectId = boundMaps.active.get(normChild);
        const archivedInfo = alreadyBoundProjectId ? undefined : boundMaps.archived.get(normChild);
        const manifestProbe =
          !alreadyBoundProjectId && !archivedInfo ? readProjectManifest(realChild) : { exists: false };
        const hasTidehandManifest = manifestProbe.exists;
        const reclaimableConversationCount =
          !alreadyBoundProjectId && !archivedInfo ? (reclaimableConvCountByRoot.get(normChild) ?? 0) : 0;
        const canBind =
          !alreadyBoundProjectId && !archivedInfo && canBindHostDir(realChild, homeReal, deps.dataRoot, dataRootReal);
        entries.push({
          name: dirent.name,
          path: realChild,
          hasGit: existsSync(join(realChild, '.git')),
          isObsidian: existsSync(join(realChild, '.obsidian')),
          ...(alreadyBoundProjectId ? { alreadyBoundProjectId } : {}),
          ...(archivedInfo ? { archivedProjectId: archivedInfo.id, archivedProjectName: archivedInfo.name } : {}),
          ...(hasTidehandManifest ? { hasTidehandManifest: true } : {}),
          ...(manifestProbe.data?.name ? { manifestName: manifestProbe.data.name } : {}),
          ...(manifestProbe.data?.icon ? { manifestIcon: manifestProbe.data.icon } : {}),
          ...(manifestProbe.data?.color ? { manifestColor: manifestProbe.data.color } : {}),
          ...(reclaimableConversationCount > 0 ? { reclaimableConversationCount } : {}),
          canBind,
        });
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));

      const rawParent = dirname(currentPath);
      const parentPath =
        rawParent !== currentPath && allowedRoots.some((root) => isPathInsideOrEqual(rawParent, root))
          ? rawParent
          : null;

      const normCurrent = normalizePathForCompare(currentPath);
      return {
        currentPath,
        parentPath,
        canBindCurrent:
          !boundMaps.active.has(normCurrent) &&
          !boundMaps.archived.has(normCurrent) &&
          canBindHostDir(currentPath, homeReal, deps.dataRoot, dataRootReal),
        roots: quickRoots,
        entries,
      };
    },

    'projects.hostDirs.create': (input) => {
      assertOwnerDirectOrigin(input);
      const homeReal = resolveHomeReal();
      const dataRootReal = resolveDataRootReal();
      const parentRaw = text(input.parentPath, 'parentPath', 1024);
      const parentReal = assertAllowedHostBrowsePath(parentRaw, homeReal, dataRootReal);
      const dirName = text(input.name, 'name', 120);
      if (
        !dirName ||
        dirName.startsWith('.') ||
        dirName.includes('/') ||
        dirName.includes('\\') ||
        dirName.includes('..') ||
        dirName.includes('\0') ||
        SENSITIVE_HOST_DIR_SEGMENTS_LOWER.has(dirName.toLowerCase())
      ) {
        throw new HostError('INVALID_FIELD', { field: 'name', reason: 'Invalid folder name.' });
      }
      const target = join(parentReal, dirName);
      if (isSensitiveHostDir(target, homeReal, dataRootReal)) {
        throw new HostError('FORBIDDEN', { reason: 'Cannot create directory inside sensitive path.' });
      }
      if (existsSync(target)) {
        throw new HostError('ALREADY_EXISTS', { field: 'name', path: target });
      }
      mkdirSync(target, { recursive: false });
      const createdReal = realpathSync(target);
      const entry: HostDirEntry = {
        name: dirName,
        path: createdReal,
        hasGit: false,
        isObsidian: false,
        canBind: canBindHostDir(createdReal, homeReal, deps.dataRoot, dataRootReal),
      };
      return { entry };
    },

    'projects.sharing.list': (input) => {
      assertOwnerDirectOrigin(input);
      const project = getProject(text(input.projectId, 'projectId', 200));
      const principals = aclStore.listPrincipals().filter((p) => p.id !== OWNER_PRINCIPAL_ID);
      const members: ProjectSharingMemberView[] = principals.map((principal) => {
        const mode: ProjectGrantMode = principal.projects?.grants?.[project.id] ?? 'none';
        const scope = principal.projects?.scopes?.[project.id];
        const conversationMode: ProjectConversationMode = scope?.conversationMode === 'shared' ? 'shared' : 'isolated';
        const excludedSubdirs = Array.isArray(scope?.excludedSubdirs) ? [...scope.excludedSubdirs] : [];
        return {
          principalId: principal.id,
          displayName: principal.displayName,
          preset: principal.preset,
          version: principal.version,
          mode,
          conversationMode,
          excludedSubdirs,
          missingBoundExecutorsCount: countMissingBoundExecutors(principal, project, mode),
        };
      });
      return { projectId: project.id, members };
    },

    'projects.sharing.update': (input) => {
      assertOwnerDirectOrigin(input);
      const project = getProject(text(input.projectId, 'projectId', 200));
      const principalId = text(input.principalId, 'principalId', 200);
      if (principalId === OWNER_PRINCIPAL_ID) {
        throw new HostError('FORBIDDEN', { reason: 'Cannot modify host owner project grant.' });
      }
      const rawMode = text(input.mode, 'mode', 32);
      if (rawMode !== 'none' && rawMode !== 'view_only' && rawMode !== 'collaborate') {
        throw new HostError('INVALID_FIELD', {
          field: 'mode',
          reason: 'Expected none, view_only, or collaborate.',
        });
      }
      const mode: ProjectGrantMode = rawMode;
      const conversationMode: ProjectConversationMode = input.conversationMode === 'shared' ? 'shared' : 'isolated';
      const excludedSubdirs = normalizeExcludedSubdirs(input.excludedSubdirs);
      const syncBaseExecutors = input.syncBaseExecutors === true;
      const isRemoteOrigin =
        input.origin && typeof input.origin === 'object' && (input.origin as Data).kind === 'remote';
      const expectedVersion =
        typeof input.expectedVersion === 'number' && Number.isInteger(input.expectedVersion)
          ? input.expectedVersion
          : undefined;
      if (isRemoteOrigin && expectedVersion === undefined) {
        throw new HostError('INVALID_FIELD', {
          field: 'expectedVersion',
          reason: 'Remote sharing updates require expectedVersion for optimistic concurrency.',
        });
      }

      const existing = aclStore.listPrincipals().find((p) => p.id === principalId);
      if (!existing) {
        throw new HostError('NOT_FOUND', { principalId });
      }

      const nextProjectGrants: Record<string, ProjectGrantMode> = { ...(existing.projects?.grants ?? {}) };
      const nextProjectScopes: Record<string, ProjectGrantScope> = {};
      for (const [pid, sc] of Object.entries(existing.projects?.scopes ?? {})) {
        nextProjectScopes[pid] = {
          ...(sc.conversationMode ? { conversationMode: sc.conversationMode } : {}),
          ...(Array.isArray(sc.excludedSubdirs) ? { excludedSubdirs: [...sc.excludedSubdirs] } : {}),
        };
      }

      if (mode === 'none') {
        delete nextProjectGrants[project.id];
        delete nextProjectScopes[project.id];
      } else {
        nextProjectGrants[project.id] = mode;
        nextProjectScopes[project.id] = {
          conversationMode,
          ...(excludedSubdirs.length > 0 ? { excludedSubdirs } : {}),
        };
      }

      const nextBotGrants: Record<string, BotGrantMode> = { ...existing.bots.grants };
      const nextGroupGrants: Record<string, GroupGrantMode> = { ...(existing.groups?.grants ?? {}) };
      if (mode !== 'none' && syncBaseExecutors) {
        const { rank: minRank, minMode } = requiredExecutorRank(mode);
        const boundBots = [...new Set([project.leadBotId, ...(project.memberBotIds ?? [])].filter(Boolean))];
        for (const botId of boundBots) {
          if (executorGrantRank(nextBotGrants[botId]) < minRank) {
            nextBotGrants[botId] = minMode;
          }
        }
        for (const groupId of project.groupChatIds ?? []) {
          if (executorGrantRank(nextGroupGrants[groupId]) < minRank) {
            nextGroupGrants[groupId] = minMode;
          }
        }
      }

      const payload: SavePrincipalInput = {
        id: existing.id,
        expectedVersion: expectedVersion ?? existing.version,
        displayName: existing.displayName,
        preset: existing.preset,
        bots: { grants: nextBotGrants },
        groups: { grants: nextGroupGrants },
        flows: {
          grants: { ...existing.flows.grants },
          canToggleSchedules: existing.flows.canToggleSchedules,
        },
        projects: {
          grants: nextProjectGrants,
          scopes: nextProjectScopes,
        },
        capabilities: { ...existing.capabilities },
        notifications: { ...existing.notifications },
        quota: existing.quota ?? null,
        ...(input.confirmSharePrivacyIsolated === true ? { confirmSharePrivacyIsolated: true } : {}),
      };

      const saved = aclStore.savePrincipal(payload);
      onAclChanged?.(saved.id);
      notify();

      const updatedScope = saved.projects?.scopes?.[project.id];
      const savedMode = saved.projects?.grants?.[project.id] ?? 'none';
      const member: ProjectSharingMemberView = {
        principalId: saved.id,
        displayName: saved.displayName,
        preset: saved.preset,
        version: saved.version,
        mode: savedMode,
        conversationMode: updatedScope?.conversationMode === 'shared' ? 'shared' : 'isolated',
        excludedSubdirs: Array.isArray(updatedScope?.excludedSubdirs) ? [...updatedScope.excludedSubdirs] : [],
        missingBoundExecutorsCount: countMissingBoundExecutors(saved, project, savedMode),
      };
      return { member };
    },
  };
}
