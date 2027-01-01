import { existsSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import type { Item, Store } from '../../../shared/host';
import {
  isProjectDailyNoteEnabled,
  type ProjectDirectoryInspectionResult,
  type ProjectDirectoryReclaimableSummary,
  type ProjectRecord,
  type ProjectRemovalTombstoneRecord,
} from '../../../shared/projects';
import {
  STORE_TABLES,
  type StoredBotRecord,
  type StoredGroupChatRecord,
  type StoredSessionRecord,
} from '../../../shared/store-tables';
import { detectProjectSyncEnvironment } from '../../policy/project-scope';
import { listProjectMemoryFiles } from './memory';
import { readProjectAutomations, readProjectManifest, resolveInstructionsFileName } from './manifest';
import { countProjectPdfAnnotationFiles, rebindProjectPdfAnnotations } from './pdf-annotations';

export function normalizeProjectRootCompare(p: string): string {
  const resolved = resolve(p);
  return process.platform === 'darwin' || process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

type GroupSessionRow = Item & {
  groupChatId?: string;
  projectId?: string;
  privacyIsolated?: boolean;
  version?: number;
  updatedAt?: number;
};

/**
 * Stamps or clears `privacyIsolated` on every bot & group session currently scoped to `projectId`.
 */
export function stampProjectSessionsPrivacy(store: Store, projectId: string, privacyIsolated: boolean): void {
  if (!projectId) return;
  for (const sess of store.list<StoredSessionRecord>(STORE_TABLES.bot_sessions)) {
    if (sess.projectId !== projectId) continue;
    if (privacyIsolated && sess.privacyIsolated === true) continue;
    if (!privacyIsolated && sess.privacyIsolated !== true) continue;
    const next: StoredSessionRecord = { ...sess };
    if (privacyIsolated) next.privacyIsolated = true;
    else delete next.privacyIsolated;
    store.put(STORE_TABLES.bot_sessions, next);
  }
  for (const gSess of store.list<GroupSessionRow>(STORE_TABLES.group_sessions)) {
    if (gSess.projectId !== projectId) continue;
    if (privacyIsolated && gSess.privacyIsolated === true) continue;
    if (!privacyIsolated && gSess.privacyIsolated !== true) continue;
    const next: GroupSessionRow = { ...gSess };
    if (privacyIsolated) next.privacyIsolated = true;
    else delete next.privacyIsolated;
    store.put(STORE_TABLES.group_sessions, next);
  }
}

/**
 * Records a lightweight removal tombstone when a project is removed while keeping `.tidehand/` metadata,
 * enabling subsequent same-directory re-imports to reclaim orphaned conversations and PDF annotations.
 */
export function recordProjectRemovalTombstone(
  store: Store,
  project: ProjectRecord,
  removedAt: number,
): ProjectRemovalTombstoneRecord {
  const record: ProjectRemovalTombstoneRecord = {
    id: project.id,
    projectId: project.id,
    rootPath: project.rootPath,
    normalizedRootPath: normalizeProjectRootCompare(project.rootPath),
    name: project.name,
    ...(project.icon ? { icon: project.icon } : {}),
    ...(project.color ? { color: project.color } : {}),
    leadBotId: project.leadBotId,
    memberBotIds: [...(project.memberBotIds ?? [])],
    groupChatIds: [...(project.groupChatIds ?? [])],
    flowIds: [...(project.flowIds ?? [])],
    ...(project.privacyIsolated ? { privacyIsolated: true } : {}),
    ...(project.secondaryLock ? { secondaryLock: true } : {}),
    removedAt,
  };
  store.put<ProjectRemovalTombstoneRecord>(STORE_TABLES.project_removal_tombstones, record);
  return record;
}

export function findMatchingTombstonesForRoot(store: Store, rootPath: string): ProjectRemovalTombstoneRecord[] {
  const targetNorm = normalizeProjectRootCompare(rootPath);
  return store
    .list<ProjectRemovalTombstoneRecord>(STORE_TABLES.project_removal_tombstones)
    .filter((row) => row.normalizedRootPath === targetNorm)
    .sort((a, b) => (b.removedAt ?? 0) - (a.removedAt ?? 0));
}

export function countProjectConversationsByIds(store: Store, projectIds: ReadonlySet<string>): number {
  if (projectIds.size === 0) return 0;
  let count = 0;
  for (const sess of store.list<StoredSessionRecord>(STORE_TABLES.bot_sessions)) {
    if (sess.projectId && projectIds.has(sess.projectId)) count += 1;
  }
  for (const gSess of store.list<GroupSessionRow>(STORE_TABLES.group_sessions)) {
    if (gSess.projectId && projectIds.has(gSess.projectId)) count += 1;
  }
  return count;
}

export function summarizeReclaimableForRoot(
  store: Store,
  dataRoot: string | undefined,
  rootPath: string,
): ProjectDirectoryReclaimableSummary | undefined {
  const tombstones = findMatchingTombstonesForRoot(store, rootPath);
  if (tombstones.length === 0) return undefined;
  const idSet = new Set(tombstones.map((t) => t.projectId));
  const conversationCount = countProjectConversationsByIds(store, idSet);
  let pdfAnnotationFilesCount = 0;
  for (const tid of idSet) {
    pdfAnnotationFilesCount += countProjectPdfAnnotationFiles(dataRoot, tid);
  }
  const latest = tombstones[0]!;
  const leadBot = latest.leadBotId ? store.get<StoredBotRecord>(STORE_TABLES.bots, latest.leadBotId) : undefined;
  const previousLeadBotExists = Boolean(leadBot && !leadBot.archived);
  return {
    tombstoneIds: tombstones.map((t) => t.projectId),
    previousName: latest.name,
    ...(latest.leadBotId ? { previousLeadBotId: latest.leadBotId } : {}),
    previousLeadBotExists,
    conversationCount,
    pdfAnnotationFilesCount,
    removedAt: latest.removedAt,
  };
}

/**
 * Read-only directory inspector for smart Add / Import / Restore Project flows.
 */
export function inspectProjectDirectory(deps: {
  store: Store;
  dataRoot?: string;
  validateProjectDir: (rawPath: string, field: string) => string;
  rawPath: string;
}): ProjectDirectoryInspectionResult {
  const { store, dataRoot } = deps;
  const rootPath = deps.validateProjectDir(deps.rawPath, 'rootPath');
  const normRoot = normalizeProjectRootCompare(rootPath);
  const folderLabel = basename(rootPath) || rootPath;
  const syncEnvFlags = detectProjectSyncEnvironment(rootPath);

  const allProjects = store.list<ProjectRecord>(STORE_TABLES.projects);
  const activeMatch = allProjects.find((p) => !p.archived && normalizeProjectRootCompare(p.rootPath) === normRoot);
  if (activeMatch) {
    return {
      kind: 'active_bound',
      rootPath,
      folderLabel,
      syncEnvFlags,
      boundProject: {
        id: activeMatch.id,
        name: activeMatch.name,
        ...(activeMatch.icon ? { icon: activeMatch.icon } : {}),
        ...(activeMatch.color ? { color: activeMatch.color } : {}),
        archived: false,
      },
      hasManifest: readProjectManifest(rootPath).exists,
      memoryFileCount: 0,
      automationsCount: 0,
    };
  }

  const archivedMatch = allProjects.find((p) => p.archived && normalizeProjectRootCompare(p.rootPath) === normRoot);
  if (archivedMatch) {
    const conversationCount = countProjectConversationsByIds(store, new Set([archivedMatch.id]));
    const memoryFileCount = listProjectMemoryFiles(rootPath).length;
    return {
      kind: 'archived_bound',
      rootPath,
      folderLabel,
      syncEnvFlags,
      boundProject: {
        id: archivedMatch.id,
        name: archivedMatch.name,
        ...(archivedMatch.icon ? { icon: archivedMatch.icon } : {}),
        ...(archivedMatch.color ? { color: archivedMatch.color } : {}),
        archived: true,
        conversationCount,
        memoryFileCount,
        boundGroupsCount: (archivedMatch.groupChatIds ?? []).length,
        boundFlowsCount: (archivedMatch.flowIds ?? []).length,
      },
      hasManifest: readProjectManifest(rootPath).exists,
      memoryFileCount,
      automationsCount: 0,
    };
  }

  const manifestRes = readProjectManifest(rootPath);
  const automationsRes = readProjectAutomations(rootPath);
  const memoryFileCount = listProjectMemoryFiles(rootPath).length;
  const automationsCount = (automationsRes.data?.schedules?.length ?? 0) + (automationsRes.data?.watchers?.length ?? 0);
  const candidateInstructions = resolveInstructionsFileName(rootPath, manifestRes.data);
  const resolvedInstructionsFile = existsSync(join(rootPath, candidateInstructions))
    ? candidateInstructions
    : undefined;
  const reclaimable = summarizeReclaimableForRoot(store, dataRoot, rootPath);

  const manifestPreview = manifestRes.data
    ? {
        ...(manifestRes.data.name ? { name: manifestRes.data.name } : {}),
        ...(manifestRes.data.icon ? { icon: manifestRes.data.icon } : {}),
        ...(manifestRes.data.color ? { color: manifestRes.data.color } : {}),
        ...(manifestRes.data.templateId ? { templateId: manifestRes.data.templateId } : {}),
        ...(typeof manifestRes.data.templateVersion === 'number'
          ? { templateVersion: manifestRes.data.templateVersion }
          : {}),
        ...(manifestRes.data.focusMode ? { focusMode: manifestRes.data.focusMode } : {}),
        ...(typeof manifestRes.data.privacyIsolated === 'boolean'
          ? { privacyIsolated: manifestRes.data.privacyIsolated }
          : {}),
        ...(typeof manifestRes.data.secondaryLock === 'boolean'
          ? { secondaryLock: manifestRes.data.secondaryLock }
          : {}),
        ...(manifestRes.data.instructionsFile ? { instructionsFile: manifestRes.data.instructionsFile } : {}),
        pinnedFilesCount: manifestRes.data.pinnedFiles?.length ?? 0,
        actionsCount: manifestRes.data.actions?.length ?? 0,
        immutableDirsCount: manifestRes.data.immutableDirs?.length ?? 0,
        dailyNoteEnabled: isProjectDailyNoteEnabled(manifestRes.data.dailyNote),
      }
    : undefined;

  const hasReclaimableAssets = Boolean(
    reclaimable && (reclaimable.conversationCount > 0 || reclaimable.pdfAnnotationFilesCount > 0),
  );
  const isExistingProject = manifestRes.exists || hasReclaimableAssets;

  return {
    kind: isExistingProject ? 'existing_project' : 'new_folder',
    rootPath,
    folderLabel,
    syncEnvFlags,
    hasManifest: manifestRes.exists,
    ...(manifestRes.corruptError ? { manifestCorruptError: manifestRes.corruptError } : {}),
    ...(manifestRes.readOnlyHigherVersion ? { manifestReadOnlyHigherVersion: true } : {}),
    ...(manifestPreview ? { manifestPreview } : {}),
    ...(resolvedInstructionsFile ? { resolvedInstructionsFile } : {}),
    memoryFileCount,
    automationsCount,
    ...(reclaimable ? { reclaimable } : {}),
  };
}

/**
 * Rebinds orphaned bot/group sessions belonging to removed-project tombstones for `rootPath`
 * inside the caller's active SQLite transaction. Returns the consumed old project IDs so the
 * caller can run filesystem PDF sidecar migration safely after the DB transaction commits.
 */
export function reclaimRemovedProjectSessionsInTx(params: {
  store: Store;
  rootPath: string;
  newProjectId: string;
  privacyIsolated: boolean;
  nowMs: number;
}): {
  conversations: number;
  reclaimedBotIds: string[];
  reclaimedGroupChatIds: string[];
  consumedOldProjectIds: string[];
} {
  const { store, rootPath, newProjectId, privacyIsolated, nowMs } = params;
  const tombstones = findMatchingTombstonesForRoot(store, rootPath);
  if (tombstones.length === 0) {
    return { conversations: 0, reclaimedBotIds: [], reclaimedGroupChatIds: [], consumedOldProjectIds: [] };
  }

  const oldIds = tombstones.map((t) => t.projectId).filter((id) => id !== newProjectId);
  const oldIdSet = new Set(oldIds);
  let conversations = 0;
  const botIdSet = new Set<string>();
  const groupIdSet = new Set<string>();

  for (const sess of store.list<StoredSessionRecord>(STORE_TABLES.bot_sessions)) {
    if (!sess.projectId || !oldIdSet.has(sess.projectId)) continue;
    const next: StoredSessionRecord = {
      ...sess,
      projectId: newProjectId,
      version: (typeof sess.version === 'number' ? sess.version : 1) + 1,
      updatedAt: Math.max(sess.updatedAt ?? 0, nowMs),
    };
    if (privacyIsolated) next.privacyIsolated = true;
    else delete next.privacyIsolated;
    store.put(STORE_TABLES.bot_sessions, next);
    conversations += 1;
    if (sess.botId) {
      const bot = store.get<StoredBotRecord>(STORE_TABLES.bots, sess.botId);
      if (bot && !bot.archived) botIdSet.add(sess.botId);
    }
  }

  for (const gSess of store.list<GroupSessionRow>(STORE_TABLES.group_sessions)) {
    if (!gSess.projectId || !oldIdSet.has(gSess.projectId)) continue;
    const next: GroupSessionRow = {
      ...gSess,
      projectId: newProjectId,
      version: (typeof gSess.version === 'number' ? gSess.version : 1) + 1,
      updatedAt: Math.max(gSess.updatedAt ?? 0, nowMs),
    };
    if (privacyIsolated) next.privacyIsolated = true;
    else delete next.privacyIsolated;
    store.put(STORE_TABLES.group_sessions, next);
    conversations += 1;
    if (gSess.groupChatId) {
      const gc = store.get<StoredGroupChatRecord>(STORE_TABLES.group_chats, gSess.groupChatId);
      if (gc && !gc.archived) groupIdSet.add(gSess.groupChatId);
    }
  }

  for (const t of tombstones) {
    store.remove(STORE_TABLES.project_removal_tombstones, t.id);
  }

  return {
    conversations,
    reclaimedBotIds: [...botIdSet],
    reclaimedGroupChatIds: [...groupIdSet],
    consumedOldProjectIds: oldIds,
  };
}

/**
 * Post-commit filesystem migration for host-local PDF annotation sidecars.
 */
export function finalizeReclaimedPdfAnnotations(
  dataRoot: string | undefined,
  consumedOldProjectIds: readonly string[],
  newProjectId: string,
  nowMs: number,
): number {
  return rebindProjectPdfAnnotations(dataRoot, consumedOldProjectIds, newProjectId, nowMs);
}
