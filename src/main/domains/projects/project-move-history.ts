import {
  isSensitiveWorkspacePath,
  isSensitiveCredentialPath,
  isZeroFloorProtectedPath,
} from '../../policy/sensitive-paths';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join, posix } from 'node:path';
import { HostError } from '../../../shared/host';
import type { ProjectRecord } from '../../../shared/projects';
import type { ProjectWriteReceipt } from '../../../shared/store-tables';
import {
  isPathInImmutableDir,
  readProjectImmutableDirsSync,
  doesPathContainExcludedSubdir,
} from '../../policy/project-scope';
import type { ProjectFileHandlersDeps } from './file-handlers';
import { migrateProjectFileHistoryPath, readProjectFileHistorySnapshot } from './file-history';
import { moveProjectEntry } from './file-ops';
import { resolveSafeProjectPath, readProjectFile, writeProjectFile } from './files';
import { sha256Utf8 } from './manifest';

type Access = ReturnType<ProjectFileHandlersDeps['resolveCallerAccess']>;
export type LinkSnapshot = { path: string; id: string; after: string };
const maxMoveBytes = 16 * 1024 * 1024;

function version(p: ProjectRecord, path: string, a: Access) {
  const resolved = resolveSafeProjectPath(p.rootPath, path, { mustExist: true });
  if (doesPathContainExcludedSubdir(p.rootPath, resolved.absPath, a.excludedSubdirs))
    throw new HostError('FILE_NOT_FOUND');
  const digest = createHash('sha256');
  const treeContent = createHash('sha256');
  let count = 0;
  let remaining = maxMoveBytes;
  const scan = (abs: string, rel: string) => {
    if (
      isSensitiveWorkspacePath(path + rel) ||
      isSensitiveCredentialPath(path + rel) ||
      isZeroFloorProtectedPath(path + rel)
    )
      throw new HostError('FILE_CONFLICT');
    const st = lstatSync(abs);
    if (++count > 300 || (!st.isFile() && !st.isDirectory())) throw new HostError('FILE_CONFLICT');
    digest.update(JSON.stringify([rel, st.isDirectory(), st.dev, st.ino, st.size]));
    treeContent.update(JSON.stringify([rel, st.isDirectory(), st.dev, st.isDirectory() ? st.ino : null, st.size]));
    if (st.isDirectory()) {
      const entries = readdirSync(abs);
      if (entries.length > 300) throw new HostError('FILE_CONFLICT');
      for (const child of entries.sort()) scan(join(abs, child), rel + '/' + child);
    } else {
      remaining -= st.size;
      if (remaining < 0) throw new HostError('FILE_TOO_LARGE');
      const bytes = readFileSync(abs);
      digest.update(bytes);
      treeContent.update(bytes);
    }
  };
  scan(resolved.absPath, '');
  return {
    sha256: digest.digest('hex'),
    treeContent: treeContent.digest('hex'),
    entryKind: lstatSync(resolved.absPath).isDirectory() ? ('dir' as const) : ('file' as const),
  };
}

export function recordPathChange(
  p: ProjectRecord,
  a: Access,
  kind: 'rename' | 'move' | 'trash',
  from: string,
  to: string,
  at: number,
  links: LinkSnapshot[],
  total: number,
  batchId?: string,
) {
  const row: ProjectWriteReceipt = {
    id: randomUUID(),
    kind,
    at,
    relPath: to,
    previousPath: from,
    state: 'committed',
    sha256: '',
    beforeSha256: '',
    hash: '',
    batchId,
  };
  if (kind !== 'trash' && from !== to && total === links.length && total <= 128) {
    try {
      Object.assign(row, version(p, to, a), { undoUntil: at + 7 * 86400000, links });
    } catch {
      // Keep the activity visible without offering an unsafe or unbounded reversal.
    }
  }
  return row;
}

// A verified link restoration uses atomic replacement, so a sibling moved earlier
// in the same batch may have its original bytes again but a different inode.
export function afterBatchRestore(
  p: ProjectRecord,
  a: Access,
  undone: ProjectWriteReceipt,
  restored: string[],
  prior: ProjectWriteReceipt,
) {
  if (
    !undone.batchId ||
    prior.batchId !== undone.batchId ||
    prior.kind !== 'move' ||
    prior.state !== 'committed' ||
    !prior.treeContent ||
    prior.aclVersion !== a.aclVersion ||
    prior.at > undone.at ||
    !restored.some((path) => path === prior.relPath || path.startsWith(prior.relPath + '/'))
  )
    return prior;
  try {
    const actual = version(p, prior.relPath, a);
    if (actual.treeContent === prior.treeContent) return { ...prior, restoredVersion: actual.sha256 };
  } catch {
    // No verifiable version means the original conflict check must remain in effect.
  }
  return prior;
}

export function undoPathChange(deps: ProjectFileHandlersDeps, p: ProjectRecord, a: Access, row: ProjectWriteReceipt) {
  const from = row.relPath;
  const to = row.previousPath;
  if (!to || !row.entryKind || version(p, from, a).sha256 !== (row.restoredVersion ?? row.sha256))
    throw new HostError('FILE_CONFLICT');
  const immutable = readProjectImmutableDirsSync(p.rootPath);
  const snapshots = (row.links ?? []).map((link) => {
    const file = readProjectFile(p, link.path, a);
    if (
      !file.capability.editable ||
      file.sha256 !== link.after ||
      isPathInImmutableDir(p.rootPath, link.path, immutable).blocked
    )
      throw new HostError('FILE_CONFLICT');
    const snapshot = readProjectFileHistorySnapshot({
      project: p,
      relPath: link.path,
      dataRoot: deps.dataRoot,
      snapshotId: link.id,
      resolveSafePath: resolveSafeProjectPath,
      excludedSubdirs: a.excludedSubdirs,
    });
    if (snapshot.entry.source !== 'link_rewrite' || snapshot.entry.sha256 !== sha256Utf8(snapshot.content))
      throw new HostError('FILE_CONFLICT');
    const dest = link.path === from || link.path.startsWith(from + '/') ? to + link.path.slice(from.length) : link.path;
    return { dest, before: snapshot.content, expected: link.after };
  });
  const parent = posix.dirname(to);
  deps.projectWatcher.markInternalWrite(p.id, from);
  const moved = moveProjectEntry(p, {
    ...a,
    relPath: from,
    targetParentRelDir: parent === '.' ? '' : parent,
    targetName: posix.basename(to),
  });
  deps.projectWatcher.markInternalWrite(p.id, moved.newRelPath);
  migrateProjectFileHistoryPath({ dataRoot: deps.dataRoot, projectId: p.id, ...moved });
  const touched: string[] = [];
  let incomplete = false;
  for (const snapshot of snapshots) {
    try {
      deps.projectWatcher.markInternalWrite(p.id, snapshot.dest);
      writeProjectFile(p, {
        ...a,
        relPath: snapshot.dest,
        content: snapshot.before,
        expectedSha256: snapshot.expected,
        dataRoot: deps.dataRoot,
        historySource: 'restore',
      });
      touched.push(snapshot.dest);
    } catch {
      // A concurrent writer raced the preflight. Never force a link patch.
      incomplete = true;
    }
  }
  return { relPath: moved.newRelPath, oldRelPath: moved.oldRelPath, kind: row.entryKind, touched, incomplete };
}
