import { parser } from '@lezer/markdown';
import { randomUUID } from 'node:crypto';
import {
  PROJECT_SNIPPET_MAX_COUNT,
  PROJECT_SNIPPET_MAX_NAME,
  PROJECT_SNIPPET_MAX_TEXT,
  type ProjectSnippet,
  validSnippetFields,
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

  type Stored = ProjectSnippet & { mutation?: string };
  function expose({ mutation: _, ...item }: Stored, input: Data) {
    const { id, name, text, updatedAt } = item;
    return input.legacySnippets ? { id, name, text, updatedAt } : item;
  }
  function commit(row: ReturnType<typeof library>, snippets: Stored[]) {
    if (snippets.length > PROJECT_SNIPPET_MAX_COUNT || Buffer.byteLength(JSON.stringify(snippets)) > MAX_LIBRARY_BYTES)
      throw new HostError('INVALID_FIELD', { field: 'snippets', reason: 'Project snippet library full.' });
    if (snippets.length) store.put(table, { ...row, snippets });
    else store.remove(table, row.id);
  }
  function validate(values: Data) {
    const name = text(values.name, 'name', PROJECT_SNIPPET_MAX_NAME);
    if (/[\r\n\u2028\u2029]/u.test(name)) throw new HostError('INVALID_FIELD', { field: 'name' });
    const body = values.text;
    if (typeof body !== 'string' || !body.trim() || body.length > PROJECT_SNIPPET_MAX_TEXT)
      throw new HostError('INVALID_FIELD', { field: 'text' });
    const { category, starred, sourceRelPath, fields } = values;
    if (category !== undefined && (typeof category !== 'string' || category.length > 80 || /[\r\n]/.test(category)))
      throw new HostError('INVALID_FIELD', { field: 'category' });
    if (starred !== undefined && typeof starred !== 'boolean')
      throw new HostError('INVALID_FIELD', { field: 'starred' });
    if (
      sourceRelPath !== undefined &&
      (typeof sourceRelPath !== 'string' ||
        sourceRelPath.length > 2048 ||
        sourceRelPath.split('/').some((p) => !p || p === '.' || p === '..' || /[\0\r\n\\:]/.test(p)))
    )
      throw new HostError('INVALID_FIELD', { field: 'sourceRelPath' });
    if (fields !== undefined && !validSnippetFields(body, fields))
      throw new HostError('INVALID_FIELD', { field: 'fields' });
    if (fields?.length) {
      parser.parse(body).iterate({
        enter({ name, from, to }) {
          if (
            ['FencedCode', 'CodeBlock', 'InlineCode'].includes(name) &&
            fields.some((f) => f.from < to && f.to > from)
          )
            throw new HostError('INVALID_FIELD', { field: 'fields' });
        },
      });
    }
    return {
      name,
      text: body,
      ...(category?.trim() ? { category: category.trim() } : {}),
      ...(starred ? { starred } : {}),
      ...(sourceRelPath ? { sourceRelPath } : {}),
      ...(fields?.length
        ? {
            fields: fields.map(({ name, type, from, to, defaultValue, required }) => ({
              name,
              type,
              from,
              to,
              ...(defaultValue === undefined ? {} : { defaultValue }),
              ...(required ? { required } : {}),
            })),
          }
        : {}),
    };
  }
  return {
    'projects.snippets.list': (input) => ({
      snippets: library(input, false).snippets.map((item) => expose(item, input)),
    }),
    'projects.snippets.save': (input) =>
      store.transaction(() => {
        const row = library(input, true);
        const data = validate(input);
        const structured = Object.keys(data).length > 2;
        if (input.legacySnippets && structured) throw new HostError('INVALID_FIELD', { field: 'fields' });
        const existing = row.snippets.find((entry) => entry.name.normalize() === data.name.normalize());
        if (existing) {
          if (
            existing.text !== data.text ||
            (structured && JSON.stringify(data) !== JSON.stringify(validate({ ...existing })))
          )
            throw new HostError('FILE_ALREADY_EXISTS', { field: 'name' });
          return { snippet: expose(existing, input) };
        }
        const snippet: ProjectSnippet = {
          ...data,
          id: randomUUID(),
          updatedAt: now(),
          ...(structured ? { revision: 1 } : {}),
        };
        commit(row, [snippet, ...row.snippets]);
        return { snippet: expose(snippet, input) };
      }),
    'projects.snippets.update': (input) =>
      store.transaction(() => {
        const row = library(input, true);
        const id = text(input.id, 'id', 100);
        const mutation = text(input.mutationId, 'mutationId', 128);
        const old = row.snippets.find((item) => item.id === id);
        if (!old || !input.patch || typeof input.patch !== 'object' || Array.isArray(input.patch))
          throw new HostError('FILE_CONFLICT');
        const patch = input.patch as Data;
        if (old.fields?.length && patch.text !== undefined && patch.text !== old.text && !('fields' in patch))
          throw new HostError('INVALID_FIELD', { field: 'fields' });
        const data = validate({ ...old, ...patch });
        const revision = old.revision ?? 0;
        if (
          old.mutation === mutation &&
          input.expectedRevision === revision - 1 &&
          JSON.stringify(validate({ ...old })) === JSON.stringify(data)
        )
          return { snippet: expose(old, input) };
        if (old.mutation === mutation || input.expectedRevision !== revision) throw new HostError('FILE_CONFLICT');
        if (row.snippets.some((entry) => entry.id !== id && entry.name.normalize() === data.name.normalize()))
          throw new HostError('FILE_ALREADY_EXISTS', { field: 'name' });
        const snippet = { id, ...data, updatedAt: now(), revision: revision + 1, mutation };
        commit(
          row,
          row.snippets.map((item) => (item.id === id ? snippet : item)),
        );
        return { snippet: expose(snippet, input) };
      }),
    'projects.snippets.delete': (input) =>
      store.transaction(() => {
        const row = library(input, true);
        const id = text(input.id, 'id', 100);
        const old = row.snippets.find((entry) => entry.id === id);
        if (!old) return { deleted: false };
        if (input.expectedRevision !== undefined && input.expectedRevision !== (old.revision ?? 0))
          throw new HostError('FILE_CONFLICT');
        commit(
          row,
          row.snippets.filter((entry) => entry.id !== id),
        );
        return { deleted: true };
      }),
  };
}
