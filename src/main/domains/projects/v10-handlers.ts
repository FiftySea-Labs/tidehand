/**
 * Aggregates all `projects-v10` RPC handlers (Daily Journal, Unified Note Context, Cross-File Tasks)
 * to keep `src/main/domains/projects/index.ts` concise and modular.
 */

import { HostError, type Data, type Handlers, type Store } from '../../../shared/host';
import type { ProjectConfigBundle, ProjectEntityKind, ProjectRecord } from '../../../shared/projects';
import { STORE_TABLES } from '../../../shared/store-tables';
import type { RemoteAclStore } from '../../remote/acl';
import { text } from '../common';
import { createProjectJournalHandlers } from './journal-handlers';
import { applyProjectConfigBundleFiles, buildProjectConfigBundle } from './manifest';
import {
  listProjectMemoryFiles,
  readProjectMemoryFile,
  writeProjectMemoryFile,
  type ProjectMemoryWriteAuth,
} from './memory';
import { createProjectContextHandlers } from './note-context';
import { createProjectTasksHandlers } from './tasks-handlers';

export function cleanupDeletedProjectEntity(
  store: Store,
  kind: ProjectEntityKind,
  entityId: string,
  nowMs: number,
): void {
  for (const project of store.list<ProjectRecord>(STORE_TABLES.projects)) {
    if (kind === 'bot' && project.memberBotIds.includes(entityId)) {
      const nextMembers = project.memberBotIds.filter((id) => id !== entityId);
      const nextLead = project.leadBotId === entityId ? (nextMembers[0] ?? project.leadBotId) : project.leadBotId;
      store.put<ProjectRecord>(STORE_TABLES.projects, {
        ...project,
        version: project.version + 1,
        leadBotId: nextLead,
        memberBotIds: nextMembers,
        updatedAt: nowMs,
      });
    } else if (kind === 'group' && project.groupChatIds.includes(entityId)) {
      store.put<ProjectRecord>(STORE_TABLES.projects, {
        ...project,
        version: project.version + 1,
        groupChatIds: project.groupChatIds.filter((id) => id !== entityId),
        updatedAt: nowMs,
      });
    } else if (kind === 'flow' && project.flowIds.includes(entityId)) {
      store.put<ProjectRecord>(STORE_TABLES.projects, {
        ...project,
        version: project.version + 1,
        flowIds: project.flowIds.filter((id) => id !== entityId),
        updatedAt: nowMs,
      });
    }
  }
}

export function exportProjectConfigBundleHelper(project: ProjectRecord, nowMs: number): ProjectConfigBundle {
  const memoryFiles = listProjectMemoryFiles(project.rootPath).map((entry) => ({
    fileName: entry.fileName,
    content: readProjectMemoryFile(project.rootPath, entry.fileName).content,
  }));
  return buildProjectConfigBundle(project, memoryFiles, nowMs);
}

export function importProjectConfigBundleHelper(params: {
  input: Data;
  getProject: (id: string) => ProjectRecord;
  assertOwnerDirectOrigin: (input: Data) => string;
  nowMs: number;
  notify: () => void;
}): { imported: true; projectId: string; memoryCount: number } {
  params.assertOwnerDirectOrigin(params.input);
  const projectId = text(params.input.projectId, 'projectId', 200);
  const project = params.getProject(projectId);
  const bundle = params.input.bundle as ProjectConfigBundle | undefined;
  if (bundle?.format !== 'tidehand-project-config-v1') {
    throw new HostError('INVALID_FIELD', { field: 'bundle', reason: 'Unsupported project config bundle format.' });
  }
  applyProjectConfigBundleFiles(project.rootPath, bundle);
  let memoryCount = 0;
  const auth: ProjectMemoryWriteAuth = { isOwnerUiEdit: true };
  for (const mem of bundle.memoryFiles ?? []) {
    if (!mem?.fileName || typeof mem.content !== 'string') continue;
    writeProjectMemoryFile(project, { fileName: mem.fileName, content: mem.content, auth, nowMs: params.nowMs });
    memoryCount++;
  }
  params.notify();
  return { imported: true, projectId, memoryCount };
}

export interface CreateProjectV10HandlersOptions {
  store: Store;
  aclStore: Pick<RemoteAclStore, 'resolvePolicy'>;
  dataRoot?: string;
  getProject: (projectId: string) => ProjectRecord;
  markInternalWrite: (projectId: string, relPath: string) => void;
  scheduleDelta: (project: ProjectRecord, relPaths: string[], fullRefresh?: boolean) => void;
  now: () => number;
}

export function createProjectV10Handlers(opts: CreateProjectV10HandlersOptions): Handlers {
  return {
    ...createProjectJournalHandlers(opts),
    ...createProjectContextHandlers(opts),
    ...createProjectTasksHandlers(opts),
  };
}
