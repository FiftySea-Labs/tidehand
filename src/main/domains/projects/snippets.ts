import { randomUUID } from 'node:crypto';
import {
  PROJECT_SNIPPET_MAX_COUNT,
  PROJECT_SNIPPET_MAX_NAME,
  PROJECT_SNIPPET_MAX_TEXT,
  type ProjectSnippet,
} from '@tidehand/remote-protocol';
import { type Data, type Handlers, HostError, type Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import {
  getProjectGrantMode,
  isProjectCollaborator,
  isProjectReadable,
  OWNER_PRINCIPAL_ID,
  type RemoteAclStore,
} from '../../remote/acl';
import { text } from '../common';
import { resolveCallerPrincipalId } from '../entity-list-enrichment';

const table = STORE_TABLES.project_snippets;
const MAX_LIBRARY_BYTES = 256 * 1024;

export function clearProjectSnippets(store: Store, projectId: string) {
  for (const row of store.list(table)) {
    if (row.projectId === projectId) store.remove(table, row.id);
  }
}

export function createProjectSnippetHandlers(
  store: Store,
  acl: Pick<RemoteAclStore, 'resolvePolicy'>,
  getProject: (id: string) => { archived?: boolean },
  now: () => number,
): Handlers {
  function library(input: Data, write: boolean) {
    const projectId = text(input.projectId, 'projectId', 200);
    const principalId = resolveCallerPrincipalId(input);
    const mode =
      principalId === OWNER_PRINCIPAL_ID ? 'manage' : getProjectGrantMode(acl.resolvePolicy(principalId), projectId);
    if (!isProjectReadable(mode)) throw new HostError('PROJECT_NOT_FOUND');
    const project = getProject(projectId);
    if (write && (input.canWrite === false || project.archived || !isProjectCollaborator(mode))) {
      throw new HostError('FORBIDDEN');
    }
    // A private library is never part of the shared project manifest or project search index.
    const id = JSON.stringify([projectId, principalId]);
    const snippets = store.get(table, id)?.snippets ?? [];
    return { id, projectId, snippets };
  }

  return {
    'projects.snippets.list': (input) => ({ snippets: library(input, false).snippets }),
    'projects.snippets.save': (input) =>
      store.transaction(() => {
        const row = library(input, true);
        const name = text(input.name, 'name', PROJECT_SNIPPET_MAX_NAME);
        if (/[\r\n\u2028\u2029]/u.test(name)) throw new HostError('INVALID_FIELD', { field: 'name' });
        const body = input.text;
        if (typeof body !== 'string' || !body.trim() || body.length > PROJECT_SNIPPET_MAX_TEXT) {
          throw new HostError('INVALID_FIELD', { field: 'text' });
        }
        const existing = row.snippets.find((entry) => entry.name.normalize() === name.normalize());
        if (existing) {
          if (existing.text !== body) throw new HostError('FILE_ALREADY_EXISTS', { field: 'name' });
          return { snippet: existing };
        }
        const snippet: ProjectSnippet = { id: randomUUID(), name, text: body, updatedAt: now() };
        const snippets = [snippet, ...row.snippets];
        if (
          snippets.length > PROJECT_SNIPPET_MAX_COUNT ||
          Buffer.byteLength(JSON.stringify(snippets)) > MAX_LIBRARY_BYTES
        ) {
          throw new HostError('INVALID_FIELD', { field: 'snippets', reason: 'Project snippet library full.' });
        }
        store.put(table, { ...row, snippets });
        return { snippet };
      }),
    'projects.snippets.delete': (input) =>
      store.transaction(() => {
        const row = library(input, true);
        const id = text(input.id, 'id', 100);
        const snippets = row.snippets.filter((entry) => entry.id !== id);
        if (snippets.length === row.snippets.length) return { deleted: false };
        if (snippets.length) store.put(table, { ...row, snippets });
        else store.remove(table, row.id);
        return { deleted: true };
      }),
  };
}
