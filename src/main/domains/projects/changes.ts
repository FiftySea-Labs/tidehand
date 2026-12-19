import {
  HostError,
  type Data,
  type Handlers,
  type Store,
  type TurnChangeSetDetail,
  type TurnChangeSetSummary,
} from '../../../shared/host';
import type { ProjectRecord } from '../../../shared/projects';
import { STORE_TABLES } from '../../../shared/store-tables';
import {
  findProjectForExecutor,
  isPathInExcludedSubdir,
  isPathInImmutableDir,
  readProjectImmutableDirsSync,
} from '../../policy/project-scope';
import { text } from '../common';
import type { TurnChanges } from '../turn-changes';

export function changeSetBelongsToProject(project: ProjectRecord, row: TurnChangeSetSummary): boolean {
  if (row.projectId === project.id) return true;
  if (row.cwd !== project.rootPath) return false;
  const boundBotIds = new Set<string>([project.leadBotId, ...project.memberBotIds]);
  if (boundBotIds.has(row.botId)) return true;
  const boundFlowBotIds = new Set<string>((project.flowIds ?? []).map((fid) => `flow:${fid}`));
  if (boundFlowBotIds.has(row.botId)) return true;
  return false;
}

export function listProjectChangesInStore(store: Store, project: ProjectRecord, limit = 50): TurnChangeSetSummary[] {
  return store
    .list<TurnChangeSetSummary>(STORE_TABLES.turn_change_sets)
    .filter((row) => changeSetBelongsToProject(project, row))
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, Math.max(1, Math.min(200, limit)));
}

export function beginFlowProjectTurnChanges(
  store: Store,
  turnChanges: Pick<TurnChanges, 'beginFlowRun'> | undefined,
  flow: { id: string; workspacePath?: string },
  runId: string,
  allowWorkspaceWrite: boolean,
): void {
  if (!turnChanges || !allowWorkspaceWrite) return;
  const linkedProject = findProjectForExecutor(store, 'flow', flow.id);
  const workspacePath = flow.workspacePath || linkedProject?.rootPath;
  if (!workspacePath) return;
  turnChanges.beginFlowRun({
    flowId: flow.id,
    runId,
    workspacePath,
    ...(linkedProject ? { projectId: linkedProject.id } : {}),
  });
}

function filterChangeSetDetailForCaller(
  project: ProjectRecord,
  detail: TurnChangeSetDetail,
  excludedSubdirs: readonly string[],
): TurnChangeSetDetail {
  if (excludedSubdirs.length === 0) return detail;
  const visibleDiffs = detail.diffs.filter((d) => !isPathInExcludedSubdir(project.rootPath, d.path, excludedSubdirs));
  const visibleFiles = detail.files.filter((f) => !isPathInExcludedSubdir(project.rootPath, f.path, excludedSubdirs));
  if (visibleDiffs.length === 0 && visibleFiles.length === 0) {
    throw new HostError('TURN_CHANGE_NOT_FOUND', { projectId: project.id, changeSetId: detail.id });
  }
  if (visibleDiffs.length === detail.diffs.length && visibleFiles.length === detail.files.length) {
    return detail;
  }
  const additions = visibleDiffs.reduce((sum, d) => sum + d.additions, 0);
  const deletions = visibleDiffs.reduce((sum, d) => sum + d.deletions, 0);
  return {
    ...detail,
    files: visibleFiles,
    diffs: visibleDiffs,
    fileCount: visibleFiles.length,
    additions,
    deletions,
    unifiedDiff: visibleDiffs
      .map((d) => d.unifiedDiff)
      .filter(Boolean)
      .join('\n'),
  };
}

function assertChangeFilesAllowedForNonOwner(
  project: ProjectRecord,
  changeSetId: string,
  filePaths: readonly string[],
  access: { isOwner: boolean; excludedSubdirs: string[] },
): void {
  if (access.isOwner) return;
  const immutableDirs = readProjectImmutableDirsSync(project.rootPath);
  for (const relPath of filePaths) {
    if (
      access.excludedSubdirs.length > 0 &&
      isPathInExcludedSubdir(project.rootPath, relPath, access.excludedSubdirs)
    ) {
      throw new HostError('TURN_CHANGE_NOT_FOUND', { projectId: project.id, changeSetId });
    }
    if (immutableDirs.length > 0 && isPathInImmutableDir(project.rootPath, relPath, immutableDirs).blocked) {
      throw new HostError('IMMUTABLE_SOURCE_DIR', {
        relPath,
        reason: 'Files inside protected source directories cannot be reverted by non-owner collaborators.',
      });
    }
  }
}

export function createProjectChangesHandlers(deps: {
  store: Store;
  getProject: (projectId: string) => ProjectRecord;
  resolveCallerAccess: (input: Data, projectId: string) => { isOwner: boolean; excludedSubdirs: string[] };
  turnChanges?: Pick<TurnChanges, 'getDetail' | 'applyAction' | 'revertHunk'>;
  markInternalWrite: (projectId: string, relPath: string) => void;
  notify: () => void;
}): Handlers {
  const { store, getProject, resolveCallerAccess, turnChanges, markInternalWrite, notify } = deps;

  function resolveProjectChangeSet(project: ProjectRecord, changeSetId: string): TurnChangeSetSummary {
    const summary = store.get<TurnChangeSetSummary>(STORE_TABLES.turn_change_sets, changeSetId);
    if (!summary || !changeSetBelongsToProject(project, summary)) {
      throw new HostError('TURN_CHANGE_NOT_FOUND', { projectId: project.id, changeSetId });
    }
    return summary;
  }

  return {
    'projects.changes.list': (input) => {
      const projectId = text(input.projectId, 'projectId', 200);
      const limit = typeof input.limit === 'number' ? input.limit : 50;
      const project = getProject(projectId);
      const access = resolveCallerAccess(input, project.id);
      const raw = listProjectChangesInStore(store, project, limit);
      if (access.excludedSubdirs.length === 0) {
        return { changes: raw };
      }
      const filtered: TurnChangeSetSummary[] = [];
      for (const row of raw) {
        const visibleFiles = row.files.filter(
          (f) => !isPathInExcludedSubdir(project.rootPath, f.path, access.excludedSubdirs),
        );
        if (visibleFiles.length === 0) continue;
        if (visibleFiles.length === row.files.length) {
          filtered.push(row);
        } else {
          filtered.push({
            ...row,
            files: visibleFiles,
            fileCount: visibleFiles.length,
            additions: visibleFiles.reduce((sum, f) => sum + f.additions, 0),
            deletions: visibleFiles.reduce((sum, f) => sum + f.deletions, 0),
          });
        }
      }
      return { changes: filtered };
    },
    'projects.changes.get': (input) => {
      if (!turnChanges) throw new HostError('ACTION_UNSUPPORTED');
      const project = getProject(text(input.projectId, 'projectId', 200));
      const changeSetId = text(input.changeSetId ?? input.id, 'changeSetId', 200);
      const access = resolveCallerAccess(input, project.id);
      const summary = resolveProjectChangeSet(project, changeSetId);
      const detail = turnChanges.getDetail(summary.botId, summary.sessionId, summary.id);
      return filterChangeSetDetailForCaller(project, detail, access.excludedSubdirs);
    },
    'projects.changes.undo': (input) => {
      if (!turnChanges) throw new HostError('ACTION_UNSUPPORTED');
      const project = getProject(text(input.projectId, 'projectId', 200));
      const changeSetId = text(input.changeSetId ?? input.id, 'changeSetId', 200);
      const access = resolveCallerAccess(input, project.id);
      const summary = resolveProjectChangeSet(project, changeSetId);
      assertChangeFilesAllowedForNonOwner(
        project,
        changeSetId,
        summary.files.map((f) => f.path),
        access,
      );
      for (const f of summary.files) markInternalWrite(project.id, f.path);
      const res = turnChanges.applyAction(summary.botId, summary.sessionId, summary.id, 'undo');
      notify();
      return res;
    },
    'projects.changes.reapply': (input) => {
      if (!turnChanges) throw new HostError('ACTION_UNSUPPORTED');
      const project = getProject(text(input.projectId, 'projectId', 200));
      const changeSetId = text(input.changeSetId ?? input.id, 'changeSetId', 200);
      const access = resolveCallerAccess(input, project.id);
      const summary = resolveProjectChangeSet(project, changeSetId);
      assertChangeFilesAllowedForNonOwner(
        project,
        changeSetId,
        summary.files.map((f) => f.path),
        access,
      );
      for (const f of summary.files) markInternalWrite(project.id, f.path);
      const res = turnChanges.applyAction(summary.botId, summary.sessionId, summary.id, 'reapply');
      notify();
      return res;
    },
    'projects.changes.revertHunk': (input) => {
      if (!turnChanges) throw new HostError('ACTION_UNSUPPORTED');
      const project = getProject(text(input.projectId, 'projectId', 200));
      const changeSetId = text(input.changeSetId ?? input.id, 'changeSetId', 200);
      const filePath = text(input.path, 'path', 4096);
      const hunkIndex = typeof input.hunkIndex === 'number' ? input.hunkIndex : -1;
      const access = resolveCallerAccess(input, project.id);
      const summary = resolveProjectChangeSet(project, changeSetId);
      assertChangeFilesAllowedForNonOwner(project, changeSetId, [filePath], access);
      markInternalWrite(project.id, filePath);
      const detail = turnChanges.revertHunk(summary.botId, summary.sessionId, summary.id, filePath, hunkIndex);
      notify();
      return filterChangeSetDetailForCaller(project, detail, access.excludedSubdirs);
    },
  };
}
