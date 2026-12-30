import { afterBatchRestore, undoPathChange, recordPathChange, type LinkSnapshot } from './project-move-history';
import type { Data, Store, Handlers } from '../../../shared/host';
import { HostError } from '../../../shared/host';
import type { ProjectRecord } from '../../../shared/projects';
import { STORE_TABLES, type ProjectWriteReceipt } from '../../../shared/store-tables';
import { isPathInExcludedSubdir } from '../../policy/project-scope';
import { text } from '../common';
import type { ProjectFileHandlersDeps } from './file-handlers';
import { readProjectFile, writeProjectFile } from './files';
import { sha256Utf8 } from './manifest';

const table = STORE_TABLES.project_write_receipts;
const day = 86400000;
type Access = ReturnType<ProjectFileHandlersDeps['resolveCallerAccess']>;
type Outcome = { relPath: string; sha256?: string; bytes?: number; mtimeMs?: number; kind?: string; created?: boolean };
export type PrepareWrite = (path: string, before: string, after: string) => void;
const rowId = (project: ProjectRecord, access: Access) => JSON.stringify([project.id, access.principalId]);
const visible = (p: ProjectRecord, a: Access, r: ProjectWriteReceipt) =>
  r.aclVersion === a.aclVersion &&
  [r.relPath, r.previousPath, ...(r.links ?? []).map((l) => l.path)].every(
    (path) => !path || !isPathInExcludedSubdir(p.rootPath, path, a.excludedSubdirs),
  );
const picked = [
  'name',
  'kind',
  'parentRelDir',
  'initialContent',
  'relPath',
  'content',
  'expectedSha256',
  'sectionHeading',
  'journalDate',
  'initialTitle',
  'initialFrontmatter',
  'createIfMissing',
  'autoTouchFrontmatter',
  'insertAt',
  'exactMarkdown',
  'moveIntent',
  'templateId',
  'templateBody',
  'templateVars',
  'onExists',
];

function insertion(before: string, after: string) {
  const size = after.length - before.length;
  if (size <= 0) return;
  let start = 0;
  while (start < before.length && before[start] === after[start]) start++;
  if (before.slice(start) !== after.slice(start + size)) return;
  return { start, size };
}
export function clearProjectReceipts(store: Store, projectId: string) {
  for (const row of store.list(table)) if (row.projectId === projectId) store.remove(table, row.id);
}

export function projectReceipts(
  deps: ProjectFileHandlersDeps,
  changed: (project: ProjectRecord, rel: string) => void,
  reindex: (project: ProjectRecord, from: string, to: string) => void,
) {
  const { store, nowFn, getProject, resolveCallerAccess } = deps;
  const load = (p: ProjectRecord, a: Access) => store.get(table, rowId(p, a))?.receipts ?? [];
  function put(p: ProjectRecord, a: Access, entry: ProjectWriteReceipt, restored?: string[]) {
    const rest = load(p, a).filter((r) => r.id !== entry.id && r.at >= nowFn() - 30 * day);
    if (rest.length >= 4096)
      throw new HostError('INVALID_FIELD', { field: 'clientMutationId', reason: 'Write receipt capacity reached' });
    const remaining =
      restored?.length && entry.batchId
        ? rest.map((r) => (visible(p, a, r) ? afterBatchRestore(p, a, entry, restored, r) : r))
        : rest;
    store.put(table, {
      id: rowId(p, a),
      projectId: p.id,
      receipts: [{ ...entry, aclVersion: a.aclVersion }, ...remaining],
    });
  }
  function perform<T extends Outcome>(
    p: ProjectRecord,
    a: Access,
    input: Data,
    kind: 'append' | 'create' | 'write',
    run: (prepare?: PrepareWrite) => T,
  ) {
    if (!input.clientMutationId) return run();
    if (!a.canWrite || p.archived) throw new HostError('FORBIDDEN');
    const id = text(input.clientMutationId, 'clientMutationId', 128);
    const hash = sha256Utf8(JSON.stringify([kind, ...picked.map((k) => input[k])]));
    const old = load(p, a).find((r) => r.id === id);
    if (old) {
      if (!visible(p, a, old)) throw new HostError('FILE_NOT_FOUND');
      if (old.hash !== hash || old.state !== 'committed' || old.at < nowFn() - 30 * day)
        throw new HostError('FILE_CONFLICT', { field: 'clientMutationId' });
      return {
        ...old.result,
        relPath: old.relPath,
        sha256: old.sha256,
        operationId: id,
        replayed: true,
        deduplicated: true,
        undoUntil: old.undoUntil,
      };
    }
    if (kind === 'create' && input.kind === 'folder') throw new HostError('INVALID_FIELD', { field: 'kind' });
    const moveAccepted = kind === 'append' && input.exactMarkdown === true && input.moveIntent === true;
    let receipt: ProjectWriteReceipt | undefined;
    let result: T;
    try {
      result = run((relPath, before, after) => {
        const range = kind === 'append' && !moveAccepted ? insertion(before, after) : undefined;
        const at = nowFn();
        receipt = {
          id,
          hash,
          at,
          kind,
          relPath,
          sha256: sha256Utf8(after),
          state: 'pending',
          beforeSha256: sha256Utf8(before),
          ...(range ? { range, undoUntil: at + 7 * day } : {}),
        };
        put(p, a, receipt);
      });
    } catch (error) {
      if (
        receipt &&
        error instanceof HostError &&
        (error.code === 'FILE_CONFLICT' || error.code === 'FILE_ALREADY_EXISTS')
      ) {
        // The conditional publish never occurred. A failure is not an ambiguous write.
        put(p, a, { ...receipt, state: 'conflict', range: undefined, undoUntil: undefined, sha256: '' });
      }
      throw error;
    }
    if (!receipt) return result;
    const { bytes, created, mtimeMs, kind: entryKind } = result;
    put(p, a, { ...receipt, state: 'committed', result: { bytes, created, mtimeMs, kind: entryKind } });
    return {
      ...result,
      operationId: id,
      undoUntil: receipt.undoUntil,
      ...(moveAccepted ? { moveAccepted: true } : {}),
    };
  }
  function record(
    p: ProjectRecord,
    a: Access,
    kind: 'rename' | 'move' | 'trash',
    from: string,
    to: string,
    links: LinkSnapshot[] = [],
    total = 0,
    batchId?: unknown,
  ) {
    try {
      const item = recordPathChange(
        p,
        a,
        kind,
        from,
        to,
        nowFn(),
        links,
        total,
        typeof batchId === 'string' && batchId.length <= 128 ? batchId : undefined,
      );
      put(p, a, item);
      return { operationId: item.id, sha256: item.sha256, undoUntil: item.undoUntil };
    } catch {
      // A completed file operation cannot be reported as a failure just because history was unavailable.
      return { historyUnavailable: true };
    }
  }
  function context(input: Data) {
    const p = getProject(text(input.projectId, 'projectId', 200));
    const a = resolveCallerAccess(input, p.id);
    if (!a.canWrite || p.archived) throw new HostError('FORBIDDEN');
    return { p, a, records: load(p, a).filter((r) => visible(p, a, r)) };
  }
  const handlers: Handlers = {
    'projects.operations.status': (input) => {
      const { records } = context(input);
      const id = text(input.clientMutationId, 'clientMutationId', 128);
      const r = records.find((item) => item.id === id);
      if (!r) return { state: 'unknown' };
      if (r.at < nowFn() - 30 * day) return { state: 'expired' };
      if (r.state === 'conflict' || r.state === 'undone') return { state: 'conflict' };
      return { state: r.state, relPath: r.relPath, ...(r.state === 'committed' ? { sha256: r.sha256 } : {}) };
    },
    'projects.operations.list': (input) => {
      const { records } = context(input);
      return {
        operations: records
          .filter((r) => r.state !== 'conflict' && r.at >= nowFn() - 7 * day)
          .slice(0, 50)
          .map(({ id, kind, state, at, relPath, sha256, undoUntil, previousPath, entryKind, batchId }) => ({
            previousPath,
            entryKind,
            batchId,
            operationId: id,
            kind,
            state,
            at,
            relPath,
            sha256,
            undoUntil,
          })),
      };
    },
    'projects.operations.undo': (input) => {
      const { p, a, records } = context(input);
      const id = text(input.operationId, 'operationId', 128);
      const r = records.find((item) => item.id === id);
      if (r && (r.kind === 'move' || r.kind === 'rename')) {
        if (!r.undoUntil || r.undoUntil < nowFn() || r.sha256 !== input.expectedAfterVersion)
          throw new HostError('FILE_CONFLICT');
        if (r.state === 'undone') return { replayed: true, relPath: r.previousPath };
        if (r.state !== 'committed') throw new HostError('FILE_CONFLICT');
        const { touched, ...result } = undoPathChange(deps, p, a, r);
        put(p, a, { ...r, state: 'undone' }, result.incomplete ? undefined : touched);
        reindex(p, result.oldRelPath, result.relPath);
        for (const path of touched) changed(p, path);
        deps.notify();
        return result;
      }
      if (
        r?.kind !== 'append' ||
        !r.range ||
        !r.undoUntil ||
        r.undoUntil < nowFn() ||
        input.expectedAfterVersion !== r.sha256
      )
        throw new HostError('FILE_CONFLICT');
      if (r.state === 'undone') return { relPath: r.relPath, replayed: true };
      if (r.state !== 'committed') throw new HostError('FILE_CONFLICT');
      const file = readProjectFile(p, r.relPath, a);
      if (file.sha256 !== r.sha256 || typeof file.content !== 'string') throw new HostError('FILE_CONFLICT');
      const { start, size } = r.range;
      const content = file.content.slice(0, start) + file.content.slice(start + size);
      if (sha256Utf8(content) !== r.beforeSha256) throw new HostError('FILE_CONFLICT');
      const out = writeProjectFile(p, {
        ...a,
        relPath: r.relPath,
        content,
        expectedSha256: r.sha256,
        dataRoot: deps.dataRoot,
      });
      put(p, a, { ...r, state: 'undone' });
      changed(p, r.relPath);
      return { relPath: r.relPath, sha256: out.sha256 };
    },
  };
  return { perform, handlers, record };
}
