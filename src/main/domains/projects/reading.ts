import { type Data, type Handlers, HostError, type Store } from '../../../shared/host';
import type { ProjectRecord } from '../../../shared/projects';
import { STORE_TABLES } from '../../../shared/store-tables';
import {
  getProjectGrantMode,
  isProjectCollaborator,
  OWNER_PRINCIPAL_ID,
  type RemoteAclStore,
  getProjectExcludedSubdirs,
} from '../../remote/acl';
import { isPathInExcludedSubdir } from '../../policy/project-scope';
import { text } from '../common';
import { resolveCallerPrincipalId } from '../entity-list-enrichment';
import { readProjectFile } from './files';
import { readProjectManifest } from './manifest';

const table = STORE_TABLES.project_reading;
const week = 7 * 86400000;

export function clearProjectReading(store: Store, projectId: string) {
  for (const row of store.list(table)) if (row.projectId === projectId) store.remove(table, row.id);
}

export function createProjectReadingHandlers(
  store: Store,
  acl: Pick<RemoteAclStore, 'resolvePolicy'>,
  getProject: (id: string) => ProjectRecord,
  now: () => number,
): Handlers {
  function access(input: Data) {
    const projectId = text(input.projectId, 'projectId', 200);
    const principalId = resolveCallerPrincipalId(input);
    const policy = principalId === OWNER_PRINCIPAL_ID ? undefined : acl.resolvePolicy(principalId);
    if (policy && !isProjectCollaborator(getProjectGrantMode(policy, projectId)))
      throw new HostError('PROJECT_NOT_FOUND');
    const project = getProject(projectId);
    const manifest = readProjectManifest(project.rootPath);
    const id = JSON.stringify([projectId, principalId]);
    const disabled =
      project.archived ||
      project.privacyIsolated ||
      project.secondaryLock ||
      manifest.data?.privacyIsolated ||
      manifest.data?.secondaryLock ||
      manifest.corruptError ||
      manifest.readOnlyHigherVersion;
    const version = policy?.version ?? 0;
    let row = store.get(table, id);
    if (disabled || (row && row.version !== version)) {
      if (row) store.remove(table, id);
      row = undefined;
    }
    const excludedSubdirs = policy ? getProjectExcludedSubdirs(policy, projectId) : [];
    const positions = (row?.positions ?? []).filter(
      (p) => p.updatedAt > now() - week && !isPathInExcludedSubdir(project.rootPath, p.relPath, excludedSubdirs),
    );
    if (row && row.positions.length !== positions.length) store.put(table, { ...row, positions });
    return { project, excludedSubdirs, disabled, enabled: !!row, row: { id, version, projectId, positions } };
  }
  return {
    'projects.reading.list': (input) => {
      const { row, enabled } = access(input);
      return { enabled, positions: row.positions };
    },
    'projects.reading.update': (input) => {
      const { project, excludedSubdirs, row, disabled, enabled } = access(input);
      if (input.canWrite === false || disabled) throw new HostError('FORBIDDEN');
      switch (input.action) {
        case 'disable':
          store.remove(table, row.id);
          return { enabled: false, positions: [] };
        case 'enable':
          break;
        case 'clear':
        case 'forget':
          if (!enabled) throw new HostError('FORBIDDEN');
          row.positions = input.action === 'clear' ? [] : row.positions.filter((p) => p.relPath !== input.relPath);
          break;
        case 'share': {
          if (!enabled) throw new HostError('FORBIDDEN');
          const path = text(input.relPath, 'relPath', 600);
          if (!/\.(md|markdown|txt)$/i.test(path) || /^[\\/]|^[a-z]:|(^|[\\/])\.\.([\\/]|$)/i.test(path))
            throw new HostError('INVALID_FIELD', { field: 'relPath' });
          const file = readProjectFile(project, path, { isRemote: true, excludedSubdirs });
          if (!file.sha256 || file.sha256 !== input.sha256 || typeof file.content !== 'string')
            throw new HostError('FILE_CONFLICT');
          const line = input.line;
          if (
            typeof line !== 'number' ||
            !Number.isSafeInteger(line) ||
            line < 1 ||
            line > file.content.split('\n').length
          )
            throw new HostError('INVALID_FIELD', { field: 'line' });
          const position = { relPath: file.relPath, sha256: file.sha256, line, updatedAt: now() };
          row.positions = [position, ...row.positions.filter((p) => p.relPath !== file.relPath)].slice(0, 20);
          break;
        }
        default:
          throw new HostError('INVALID_FIELD', { field: 'action' });
      }
      store.put(table, row);
      return { enabled: true, positions: row.positions };
    },
  };
}
