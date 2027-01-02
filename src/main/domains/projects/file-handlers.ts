import type { LinkSnapshot } from './project-move-history';
import { projectReceipts } from './project-receipts';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, extname } from 'node:path';
import {
  formatLocalFileLineSuffix,
  parseLocalFileTarget,
  resolveProjectFileLinkCandidate,
} from '@tidehand/composer-kit';
import { expandRedactedHomePath } from '../../policy/preview-path-policy';
import { HostError, type Data, type Handlers, type Store } from '../../../shared/host';
import {
  MAX_PROJECT_BINARY_STREAM_BYTES,
  type ProjectFileFilterKind,
  type ProjectFileSortMode,
  type ProjectFrontmatterValue,
  type ProjectRecord,
  type ProjectSearchKind,
} from '../../../shared/projects';
import {
  classifyProjectFileCapability,
  isPathInExcludedSubdir,
  isPathInImmutableDir,
  normalizeProjectRelPath,
  readProjectImmutableDirsSync,
} from '../../policy/project-scope';
import { classifyAttachment } from '../attachments';
import { integer, optionalText, text } from '../common';
import { appendProjectFile } from './file-append';
import {
  captureProjectBinaryFileSnapshot,
  diffProjectFileHistorySnapshot,
  listProjectFileHistory,
  migrateProjectFileHistoryPath,
  readProjectFileHistorySnapshot,
} from './file-history';
import {
  importLocalProjectFiles,
  moveProjectEntry,
  previewProjectFile,
  saveProjectAsset,
  updateProjectFileFrontmatter,
} from './file-ops';
import { bundleProjectHtmlPreviewAsync } from './html-preview-bundle';
import { rewriteProjectLinksAfterMove } from './link-rewriter';
import {
  createProjectEntry,
  listProjectDir,
  readProjectFile,
  renameProjectEntry,
  resolveSafeProjectPath,
  saveProjectUploadedFile,
  togglePinnedProjectFile,
  trashProjectEntry,
  writeProjectFile,
} from './files';
import {
  getProjectPropertiesSummary,
  indexSingleProjectFile,
  invalidateProjectIndexCache,
  listProjectBacklinks,
  removeSingleProjectFileIndex,
  syncProjectIndex,
  type ProjectIndexer,
} from './indexer';
import { deleteProjectPdfAnnotation, listProjectPdfAnnotations, upsertProjectPdfAnnotation } from './pdf-annotations';
import { getOrExtractProjectPdfSidecar } from './pdf-sidecar';
import {
  editProjectSpreadsheetCell,
  MAX_SPREADSHEET_EDIT_BYTES,
  readProjectSpreadsheetCell,
  readProjectSpreadsheetSheet,
  replaceFileAtomicallyPreservingMode,
  serializeForProjectFile,
} from './spreadsheet-editor';
import { resolveProjectRelativeFileTarget } from '../workspace-file-resolver';
import type { ProjectWatcher } from './watcher';
import { enrichDirEntriesWithWordCount } from './word-count-and-timeline';

const VALID_SEARCH_KINDS = new Set<ProjectSearchKind>(['all', 'md', 'pdf', 'media', 'sheet', 'code']);

export interface ProjectFileHandlersDeps {
  store: Store;
  dataRoot?: string;
  getProject: (id: string) => ProjectRecord;
  resolveCallerAccess: (
    input: Data,
    projectId: string,
  ) => {
    isRemote: boolean;
    principalId: string;
    aclVersion?: number;
    isOwner: boolean;
    canWrite: boolean;
    excludedSubdirs: string[];
  };
  assertOwnerDirectOrigin: (input: Data) => string;
  assertProjectManagerDirectOrigin: (input: Data, projectId: string) => string;
  nowFn: () => number;
  notify: () => void;
  trashItem?: (targetPath: string) => Promise<void>;
  projectWatcher: ProjectWatcher;
  projectIndexer: ProjectIndexer;
}

/**
 * Registers all `projects.files.*`, `projects.search`, `projects.index.*`, and `projects.watch*` RPC handlers,
 * strictly enforcing per-principal `excludedSubdirs` and `immutableDirs` across every surface.
 */
export function createProjectFileHandlers(deps: ProjectFileHandlersDeps): Handlers {
  const {
    store,
    dataRoot,
    getProject,
    resolveCallerAccess,
    assertOwnerDirectOrigin,
    assertProjectManagerDirectOrigin,
    nowFn,
    notify,
    trashItem,
    projectWatcher,
    projectIndexer,
  } = deps;
  const watchOwners = new Map<string, { projectId: string; principalId: string }>();
  const MAX_WATCHES_PER_PRINCIPAL = 6;

  function indexAndEnqueueFile(project: ProjectRecord, relPath: string) {
    indexSingleProjectFile(store, project, relPath, nowFn(), dataRoot);
    projectIndexer.enqueueSemanticFile(project.id, relPath);
  }

  function reindexAfterMoveOrRename(project: ProjectRecord, oldRelPath: string, newRelPath: string) {
    removeSingleProjectFileIndex(store, project.id, oldRelPath);
    invalidateProjectIndexCache(project.id);
    try {
      const resolved = resolveSafeProjectPath(project.rootPath, newRelPath, { mustExist: true });
      if (statSync(resolved.absPath).isDirectory()) {
        syncProjectIndex(store, project, { force: false, nowMs: nowFn(), dataRoot });
        projectIndexer.enqueueSemanticProject(project.id);
        return;
      }
    } catch {
      // Fall through to single-file reindex.
    }
    indexAndEnqueueFile(project, newRelPath);
  }

  const receipts = projectReceipts(
    deps,
    (p, path) => {
      projectWatcher.markInternalWrite(p.id, path);
      indexAndEnqueueFile(p, path);
      notify();
    },
    reindexAfterMoveOrRename,
  );
  return {
    ...receipts.handlers,
    'projects.files.classify': (input) => {
      const project = getProject(text(input.projectId, 'projectId', 200));
      const rawRelPath = text(input.relPath, 'relPath', 600);
      const access = resolveCallerAccess(input, project.id);
      if (
        access.excludedSubdirs.length > 0 &&
        isPathInExcludedSubdir(project.rootPath, rawRelPath, access.excludedSubdirs)
      ) {
        throw new HostError('FILE_NOT_FOUND', { relPath: normalizeProjectRelPath(rawRelPath) });
      }
      const { realRoot, relPath, absPath } = resolveSafeProjectPath(project.rootPath, rawRelPath);
      if (isPathInExcludedSubdir(realRoot, absPath, access.excludedSubdirs)) {
        throw new HostError('FILE_NOT_FOUND', { relPath });
      }
      const sizeBytes =
        typeof input.sizeBytes === 'number'
          ? input.sizeBytes
          : existsSync(absPath) && statSync(absPath).isFile()
            ? statSync(absPath).size
            : 0;
      const immutableDirs = readProjectImmutableDirsSync(realRoot);
      return classifyProjectFileCapability({
        rootPath: realRoot,
        relPath,
        sizeBytes,
        immutableDirs,
        isRemote: access.isRemote,
        canWrite: access.canWrite,
      });
    },
    'projects.files.listDir': (input) => {
      const project = getProject(text(input.projectId, 'projectId', 200));
      const access = resolveCallerAccess(input, project.id);
      const filterRaw = optionalText(input.filter, 'filter', 24) as ProjectFileFilterKind | undefined;
      const sortRaw = optionalText(input.sort, 'sort', 24) as ProjectFileSortMode | undefined;
      const result = listProjectDir(project, {
        relDir: optionalText(input.relDir, 'relDir', 600),
        filter:
          filterRaw === 'md' || filterRaw === 'pdf' || filterRaw === 'media' || filterRaw === 'sheet'
            ? filterRaw
            : 'all',
        sort: sortRaw === 'recent' ? 'recent' : 'name',
        isRemote: access.isRemote,
        canWrite: access.canWrite,
        includeFrontmatter: input.includeFrontmatter === true,
        excludedSubdirs: access.excludedSubdirs,
      });
      enrichDirEntriesWithWordCount(store, project, result, access.excludedSubdirs);
      return result;
    },
    'projects.files.resolve': async (input) => {
      const project = getProject(text(input.projectId, 'projectId', 200));
      const query = text(input.query, 'query', 4096);
      const sessionId = optionalText(input.sessionId, 'sessionId', 200);
      const access = resolveCallerAccess(input, project.id);

      let effectiveQuery = query;
      if (/<user>|%3cuser%3e/i.test(query)) {
        const parsedQuery = parseLocalFileTarget(query);
        if (parsedQuery?.isAbsolute) {
          const expanded = expandRedactedHomePath(parsedQuery.cleanPath);
          if (expanded !== parsedQuery.cleanPath) {
            const dirSlash = parsedQuery.isExplicitDir ? '/' : '';
            const lineSuffix = formatLocalFileLineSuffix(parsedQuery.lineStart, parsedQuery.lineEnd) ?? '';
            effectiveQuery = `${expanded}${dirSlash}${lineSuffix}`;
          }
        }
      }

      const candidate = resolveProjectFileLinkCandidate({
        rawPath: effectiveQuery,
        projectRootPath: project.rootPath,
        folderLabel:
          typeof project.folderLabel === 'string' && project.folderLabel
            ? project.folderLabel
            : basename(project.rootPath),
      });
      if (!candidate) {
        return { found: false };
      }

      const lineFields = {
        ...(candidate.lineNumber !== undefined ? { lineStart: candidate.lineNumber } : {}),
        ...(candidate.lineEnd !== undefined ? { lineEnd: candidate.lineEnd } : {}),
      };

      if (!candidate.relPath) {
        return {
          found: true,
          relPath: '',
          entryKind: 'directory' as const,
          source: 'project_exact',
          ...lineFields,
        };
      }

      if (
        access.excludedSubdirs.length > 0 &&
        isPathInExcludedSubdir(project.rootPath, candidate.relPath, access.excludedSubdirs)
      ) {
        return { found: false };
      }

      let realRoot: string;
      try {
        realRoot = realpathSync(project.rootPath);
      } catch {
        return { found: false };
      }

      const resolved = await resolveProjectRelativeFileTarget({
        store,
        projectId: project.id,
        projectRootReal: realRoot,
        relPath: candidate.relPath,
        sessionId,
        isOwner: access.isOwner,
        excludedSubdirs: access.excludedSubdirs,
        isExcluded:
          access.excludedSubdirs.length > 0
            ? (absPath) => isPathInExcludedSubdir(realRoot, absPath, access.excludedSubdirs)
            : undefined,
      });

      if (resolved.found) {
        return {
          found: true,
          relPath: resolved.relPath,
          entryKind: resolved.entryKind,
          source: resolved.source,
          ...lineFields,
        };
      }
      if (resolved.ambiguous) {
        return {
          found: false,
          ambiguous: true,
          candidates: resolved.candidates,
          ...lineFields,
        };
      }
      return { found: false };
    },
    'projects.files.read': (input) => {
      const project = getProject(text(input.projectId, 'projectId', 200));
      const relPath = text(input.relPath, 'relPath', 600);
      const access = resolveCallerAccess(input, project.id);
      return readProjectFile(project, relPath, {
        isRemote: access.isRemote,
        canWrite: access.canWrite,
        excludedSubdirs: access.excludedSubdirs,
        dataRoot,
      });
    },
    'projects.files.pdfInfo': async (input) => {
      const project = getProject(text(input.projectId, 'projectId', 200));
      const rawRelPath = text(input.relPath, 'relPath', 600);
      const access = resolveCallerAccess(input, project.id);
      if (
        access.excludedSubdirs.length > 0 &&
        isPathInExcludedSubdir(project.rootPath, rawRelPath, access.excludedSubdirs)
      ) {
        throw new HostError('FILE_NOT_FOUND', { relPath: normalizeProjectRelPath(rawRelPath) });
      }
      const { realRoot, relPath, absPath } = resolveSafeProjectPath(project.rootPath, rawRelPath, {
        mustExist: true,
      });
      if (isPathInExcludedSubdir(realRoot, absPath, access.excludedSubdirs)) {
        throw new HostError('FILE_NOT_FOUND', { relPath });
      }
      if (extname(absPath).toLowerCase() !== '.pdf') {
        throw new HostError('INVALID_FIELD', { field: 'relPath', reason: 'Expected a .pdf file.' });
      }
      const sidecar = await getOrExtractProjectPdfSidecar({
        dataRoot,
        projectId: project.id,
        filePath: absPath,
      });
      void projectIndexer.indexFileNow(project, relPath).catch(() => {});
      return {
        relPath,
        pageCount: sidecar.pageCount,
        outline: sidecar.outline,
        sha256: sidecar.sha256,
        lowTextPages: sidecar.lowTextPages ?? [],
        isScannedSuspected: sidecar.isScannedSuspected === true,
        ocrPageNumbers: sidecar.ocrPageNumbers ?? [],
      };
    },
    'projects.files.pdfAnnotations.list': (input) => {
      const project = getProject(text(input.projectId, 'projectId', 200));
      const relPath = text(input.relPath, 'relPath', 600);
      const access = resolveCallerAccess(input, project.id);
      return listProjectPdfAnnotations({
        dataRoot,
        project,
        relPath,
        excludedSubdirs: access.excludedSubdirs,
      });
    },
    'projects.files.pdfAnnotations.upsert': (input) => {
      const project = getProject(text(input.projectId, 'projectId', 200));
      const relPath = text(input.relPath, 'relPath', 600);
      const access = resolveCallerAccess(input, project.id);
      if (!access.canWrite) {
        throw new HostError('FORBIDDEN', {
          reason: 'Project collaborate permission is required to save PDF highlights.',
        });
      }
      const rawAnn =
        input.annotation && typeof input.annotation === 'object' && !Array.isArray(input.annotation)
          ? (input.annotation as Record<string, unknown>)
          : input;
      const res = upsertProjectPdfAnnotation({
        dataRoot,
        project,
        relPath,
        annotation: {
          ...(typeof rawAnn.id === 'string' && rawAnn.id.trim() ? { id: rawAnn.id.trim() } : {}),
          page: Number(rawAnn.page),
          ...(typeof rawAnn.color === 'string' ? { color: rawAnn.color } : {}),
          rects: rawAnn.rects,
          quote: typeof rawAnn.quote === 'string' ? rawAnn.quote : '',
          ...(typeof rawAnn.note === 'string' ? { note: rawAnn.note } : {}),
        },
        syncToCompanionNotes: input.syncToCompanionNotes === true,
        excludedSubdirs: access.excludedSubdirs,
        nowMs: nowFn(),
        onBeforeCompanionWrite: (companionRel) => projectWatcher.markInternalWrite(project.id, companionRel),
      });
      if (res.syncedCompanionRelPath) {
        indexSingleProjectFile(store, project, res.syncedCompanionRelPath, nowFn(), dataRoot);
      }
      notify();
      return res;
    },
    'projects.files.pdfAnnotations.delete': (input) => {
      const project = getProject(text(input.projectId, 'projectId', 200));
      const relPath = text(input.relPath, 'relPath', 600);
      const annotationId = text(input.annotationId ?? input.id, 'annotationId', 120);
      const access = resolveCallerAccess(input, project.id);
      if (!access.canWrite) {
        throw new HostError('FORBIDDEN', {
          reason: 'Project collaborate permission is required to delete PDF highlights.',
        });
      }
      const res = deleteProjectPdfAnnotation({
        dataRoot,
        project,
        relPath,
        annotationId,
        excludedSubdirs: access.excludedSubdirs,
        nowMs: nowFn(),
      });
      if (res.deleted) notify();
      return res;
    },
    'projects.files.downloadInit': (input) => {
      const project = getProject(text(input.projectId, 'projectId', 200));
      const rawRelPath = text(input.relPath, 'relPath', 600);
      const access = resolveCallerAccess(input, project.id);
      if (
        access.excludedSubdirs.length > 0 &&
        isPathInExcludedSubdir(project.rootPath, rawRelPath, access.excludedSubdirs)
      ) {
        throw new HostError('FILE_NOT_FOUND', { relPath: normalizeProjectRelPath(rawRelPath) });
      }
      const { realRoot, relPath, absPath } = resolveSafeProjectPath(project.rootPath, rawRelPath, {
        mustExist: true,
      });
      if (isPathInExcludedSubdir(realRoot, absPath, access.excludedSubdirs)) {
        throw new HostError('FILE_NOT_FOUND', { relPath });
      }
      const info = statSync(absPath);
      if (!info.isFile()) throw new HostError('RESOURCE_UNREADABLE');
      if (info.size > MAX_PROJECT_BINARY_STREAM_BYTES) {
        throw new HostError('FILE_TOO_LARGE', { maxBytes: MAX_PROJECT_BINARY_STREAM_BYTES });
      }
      const bytes = readFileSync(absPath);
      const name = basename(absPath);
      const { mimeType } = classifyAttachment(name);
      return { projectId: project.id, relPath, name, mimeType, bytes };
    },
    'projects.files.write': (input) => {
      const project = getProject(text(input.projectId, 'projectId', 200));
      const relPath = text(input.relPath, 'relPath', 600);
      const content = typeof input.content === 'string' ? input.content : '';
      const expectedSha256 =
        input.expectedSha256 === '' ? '' : optionalText(input.expectedSha256, 'expectedSha256', 128);
      const access = resolveCallerAccess(input, project.id);
      projectWatcher.markInternalWrite(project.id, relPath);
      const res = receipts.perform(project, access, input, 'write', (prepareWrite) =>
        writeProjectFile(project, {
          relPath,
          content,
          expectedSha256,
          autoTouchFrontmatter: input.autoTouchFrontmatter === true,
          isRemote: access.isRemote,
          isOwner: access.isOwner,
          excludedSubdirs: access.excludedSubdirs,
          dataRoot,
          prepareWrite,
        }),
      );
      indexAndEnqueueFile(project, res.relPath);
      notify();
      return res;
    },
    'projects.files.append': (input) => {
      const project = getProject(text(input.projectId, 'projectId', 200));
      const relPath = text(input.relPath, 'relPath', 600);
      const checked = text(input.content, 'content', 512_000);
      const content =
        input.exactMarkdown === true && typeof input.content === 'string' && input.content.length <= 512000
          ? input.content
          : checked;
      const access = resolveCallerAccess(input, project.id);
      const initialFrontmatter =
        input.initialFrontmatter &&
        typeof input.initialFrontmatter === 'object' &&
        !Array.isArray(input.initialFrontmatter)
          ? (input.initialFrontmatter as Record<string, ProjectFrontmatterValue>)
          : undefined;
      const res = receipts.perform(project, access, input, 'append', (prepareWrite) =>
        appendProjectFile(project, {
          relPath,
          content,
          sectionHeading: optionalText(input.sectionHeading, 'sectionHeading', 200),
          journalDate: optionalText(input.journalDate, 'journalDate', 32),
          createIfMissing: input.createIfMissing !== false,
          initialTitle: optionalText(input.initialTitle, 'initialTitle', 200),
          initialFrontmatter,
          expectedSha256: optionalText(input.expectedSha256, 'expectedSha256', 128),
          insertAt: input.insertAt === undefined ? undefined : Number(input.insertAt),
          exactMarkdown: input.exactMarkdown === true,
          principalId: access.principalId,
          isRemote: access.isRemote,
          isOwner: access.isOwner,
          excludedSubdirs: access.excludedSubdirs,
          prepareWrite,
        }),
      );
      projectWatcher.markInternalWrite(project.id, res.relPath);
      if (!('deduplicated' in res && res.deduplicated)) {
        indexAndEnqueueFile(project, res.relPath);
        notify();
      }
      return res;
    },
    'projects.files.createEntry': (input) => {
      const project = getProject(text(input.projectId, 'projectId', 200));
      const kindRaw = text(input.kind, 'kind', 24);
      if (kindRaw !== 'md' && kindRaw !== 'thesis' && kindRaw !== 'csv' && kindRaw !== 'folder') {
        throw new HostError('INVALID_FIELD', { field: 'kind' });
      }
      const access = resolveCallerAccess(input, project.id);
      const templateId = optionalText(input.templateId, 'templateId', 64);
      const rawVars = input.templateVars;
      const templateVars =
        rawVars && typeof rawVars === 'object' && !Array.isArray(rawVars)
          ? Object.fromEntries(
              Object.entries(rawVars as Record<string, unknown>)
                .filter(([, v]) => typeof v === 'string')
                .map(([k, v]) => [k, String(v)]),
            )
          : undefined;
      const onExists = input.onExists === 'open_or_append' ? 'open_or_append' : undefined;
      const res = receipts.perform(project, access, input, 'create', (prepareWrite) =>
        createProjectEntry(project, {
          parentRelDir: input.parentRelDir === '' ? '' : optionalText(input.parentRelDir, 'parentRelDir', 600),
          name: templateId ? (optionalText(input.name, 'name', 160) ?? '') : text(input.name, 'name', 160),
          kind: kindRaw,
          templateBody: typeof input.templateBody === 'string' ? input.templateBody : undefined,
          initialContent: typeof input.initialContent === 'string' ? input.initialContent : undefined,
          ...(templateId ? { templateId } : {}),
          ...(templateVars ? { templateVars } : {}),
          onExists: prepareWrite ? 'error' : onExists,
          isRemote: access.isRemote,
          isOwner: access.isOwner,
          excludedSubdirs: access.excludedSubdirs,
          prepareWrite,
        }),
      );
      projectWatcher.markInternalWrite(project.id, res.relPath);
      if (res.kind === 'file') {
        indexAndEnqueueFile(project, res.relPath);
      }
      notify();
      return res;
    },
    'projects.files.rename': (input) => {
      const project = getProject(text(input.projectId, 'projectId', 200));
      const access = resolveCallerAccess(input, project.id);
      const relPath = text(input.relPath, 'relPath', 600);
      projectWatcher.markInternalWrite(project.id, relPath);
      const res = renameProjectEntry(project, {
        relPath,
        newName: text(input.newName, 'newName', 160),
        isOwner: access.isOwner,
        excludedSubdirs: access.excludedSubdirs,
      });
      projectWatcher.markInternalWrite(project.id, res.newRelPath);
      migrateProjectFileHistoryPath({
        dataRoot,
        projectId: project.id,
        oldRelPath: res.oldRelPath,
        newRelPath: res.newRelPath,
      });
      const links: LinkSnapshot[] = [];
      const updatedLinks =
        input.updateLinks === false
          ? undefined
          : rewriteProjectLinksAfterMove({
              project,
              oldRelPath: res.oldRelPath,
              newRelPath: res.newRelPath,
              dataRoot,
              excludedSubdirs: access.excludedSubdirs,
              nowMs: nowFn(),
              onSnapshot: (link) => links.push(link),
              onBeforeWrite: (touchedRel) => projectWatcher.markInternalWrite(project.id, touchedRel),
            });
      if (updatedLinks && updatedLinks.touchedFiles.length > 0) {
        for (const touched of updatedLinks.touchedFiles) {
          indexAndEnqueueFile(project, touched);
        }
      }
      reindexAfterMoveOrRename(project, res.oldRelPath, res.newRelPath);
      notify();
      const receipt = receipts.record(
        project,
        access,
        'rename',
        res.oldRelPath,
        res.newRelPath,
        links,
        updatedLinks?.touchedFiles.length ?? 0,
        input.batchId,
      );
      return { ...res, ...receipt, ...(updatedLinks ? { updatedLinks } : {}) };
    },
    'projects.files.move': (input) => {
      const project = getProject(text(input.projectId, 'projectId', 200));
      const access = resolveCallerAccess(input, project.id);
      const relPath = text(input.relPath, 'relPath', 600);
      projectWatcher.markInternalWrite(project.id, relPath);
      const res = moveProjectEntry(project, {
        relPath,
        targetParentRelDir: optionalText(input.targetParentRelDir, 'targetParentRelDir', 600),
        targetName: optionalText(input.targetName, 'targetName', 160),
        isOwner: access.isOwner,
        excludedSubdirs: access.excludedSubdirs,
      });
      projectWatcher.markInternalWrite(project.id, res.newRelPath);
      migrateProjectFileHistoryPath({
        dataRoot,
        projectId: project.id,
        oldRelPath: res.oldRelPath,
        newRelPath: res.newRelPath,
      });
      const links: LinkSnapshot[] = [];
      const updatedLinks =
        input.updateLinks === false
          ? undefined
          : rewriteProjectLinksAfterMove({
              project,
              oldRelPath: res.oldRelPath,
              newRelPath: res.newRelPath,
              dataRoot,
              excludedSubdirs: access.excludedSubdirs,
              nowMs: nowFn(),
              onSnapshot: (link) => links.push(link),
              onBeforeWrite: (touchedRel) => projectWatcher.markInternalWrite(project.id, touchedRel),
            });
      if (updatedLinks && updatedLinks.touchedFiles.length > 0) {
        for (const touched of updatedLinks.touchedFiles) {
          indexAndEnqueueFile(project, touched);
        }
      }
      reindexAfterMoveOrRename(project, res.oldRelPath, res.newRelPath);
      notify();
      const receipt = receipts.record(
        project,
        access,
        'move',
        res.oldRelPath,
        res.newRelPath,
        links,
        updatedLinks?.touchedFiles.length ?? 0,
        input.batchId,
      );
      return { ...res, ...receipt, ...(updatedLinks ? { updatedLinks } : {}) };
    },
    'projects.files.history.list': (input) => {
      const project = getProject(text(input.projectId, 'projectId', 200));
      const access = resolveCallerAccess(input, project.id);
      const relPath = text(input.relPath, 'relPath', 600);
      const limit =
        typeof input.limit === 'number' && Number.isFinite(input.limit) ? Math.floor(input.limit) : undefined;
      return listProjectFileHistory({
        dataRoot,
        project,
        relPath,
        resolveSafePath: resolveSafeProjectPath,
        limit,
        excludedSubdirs: access.excludedSubdirs,
      });
    },
    'projects.files.history.diff': (input) => {
      const project = getProject(text(input.projectId, 'projectId', 200));
      const access = resolveCallerAccess(input, project.id);
      const relPath = text(input.relPath, 'relPath', 600);
      const snapshotId = text(input.snapshotId, 'snapshotId', 120);
      return diffProjectFileHistorySnapshot({
        dataRoot,
        project,
        relPath,
        snapshotId,
        resolveSafePath: resolveSafeProjectPath,
        isRemote: access.isRemote,
        excludedSubdirs: access.excludedSubdirs,
      });
    },
    'projects.files.history.restore': async (input) => {
      const project = getProject(text(input.projectId, 'projectId', 200));
      const access = resolveCallerAccess(input, project.id);
      if (!access.canWrite) {
        throw new HostError('FORBIDDEN', { reason: 'Project write permission is required to restore file history.' });
      }
      const relPath = text(input.relPath, 'relPath', 600);
      const snapshotId = text(input.snapshotId, 'snapshotId', 120);
      const expectedSha256 =
        input.expectedSha256 === '' ? '' : optionalText(input.expectedSha256, 'expectedSha256', 128);
      const snap = readProjectFileHistorySnapshot({
        dataRoot,
        project,
        relPath,
        snapshotId,
        resolveSafePath: resolveSafeProjectPath,
        excludedSubdirs: access.excludedSubdirs,
      });
      if (snap.entry.kind === 'binary' && snap.bytes) {
        const snapBytes = snap.bytes;
        const resolved = resolveSafeProjectPath(project.rootPath, snap.relPath);
        const immutableDirs = readProjectImmutableDirsSync(resolved.realRoot);
        if (!access.isOwner && isPathInImmutableDir(resolved.realRoot, resolved.absPath, immutableDirs).blocked) {
          throw new HostError('IMMUTABLE_SOURCE_DIR', { relPath: resolved.relPath });
        }
        if (snapBytes.byteLength > MAX_SPREADSHEET_EDIT_BYTES) {
          throw new HostError('FILE_TOO_LARGE', {
            relPath: resolved.relPath,
            bytes: snapBytes.byteLength,
            maxBytes: MAX_SPREADSHEET_EDIT_BYTES,
          });
        }
        return serializeForProjectFile(resolved.absPath, async () => {
          const existingExists = existsSync(resolved.absPath);
          let beforeBytes: Buffer = Buffer.alloc(0);
          let mode = 0o644;
          if (existingExists) {
            const existingSt = statSync(resolved.absPath);
            if (!existingSt.isFile()) {
              throw new HostError('INVALID_FIELD', { field: 'relPath', reason: 'Path is not a file.' });
            }
            if (existingSt.size > MAX_SPREADSHEET_EDIT_BYTES) {
              throw new HostError('FILE_TOO_LARGE', {
                relPath: resolved.relPath,
                bytes: existingSt.size,
                maxBytes: MAX_SPREADSHEET_EDIT_BYTES,
              });
            }
            mode = existingSt.mode;
            beforeBytes = readFileSync(resolved.absPath);
          }
          const beforeSha = existingExists ? createHash('sha256').update(beforeBytes).digest('hex') : '';
          if (access.isRemote && (!expectedSha256 || !expectedSha256.trim())) {
            throw new HostError('INVALID_FIELD', {
              field: 'expectedSha256',
              reason: 'Remote file restore requires a non-empty expectedSha256.',
            });
          }
          if (expectedSha256 !== undefined && expectedSha256 !== beforeSha) {
            throw new HostError('FILE_CONFLICT', { relPath: resolved.relPath, diskSha256: beforeSha });
          }
          if (beforeBytes.byteLength > 0) {
            captureProjectBinaryFileSnapshot({
              dataRoot,
              project,
              relPath: resolved.relPath,
              beforeBytes,
              afterBytes: snapBytes,
              source: 'restore',
              summary: `Before restore (${snap.entry.summary})`,
              nowMs: nowFn(),
              forceNewSnapshot: true,
            });
          }
          projectWatcher.markInternalWrite(project.id, resolved.relPath);
          await replaceFileAtomicallyPreservingMode(resolved.absPath, snapBytes, mode);
          const nextSt = statSync(resolved.absPath);
          const nextSha = createHash('sha256').update(snapBytes).digest('hex');
          indexAndEnqueueFile(project, resolved.relPath);
          notify();
          return {
            relPath: resolved.relPath,
            sha256: nextSha,
            bytes: snapBytes.byteLength,
            mtimeMs: nextSt.mtimeMs,
            restoredFromSnapshotId: snap.entry.id,
          };
        });
      }
      projectWatcher.markInternalWrite(project.id, snap.relPath);
      const written = writeProjectFile(project, {
        relPath: snap.relPath,
        content: snap.content,
        expectedSha256,
        isRemote: access.isRemote,
        isOwner: access.isOwner,
        excludedSubdirs: access.excludedSubdirs,
        dataRoot,
        historySource: 'restore',
        forceNewSnapshot: true,
      });
      indexAndEnqueueFile(project, written.relPath);
      notify();
      return { ...written, restoredFromSnapshotId: snap.entry.id };
    },
    'projects.spreadsheet.readSheet': async (input) => {
      const project = getProject(text(input.projectId, 'projectId', 200));
      const relPath = text(input.relPath, 'relPath', 600);
      const access = resolveCallerAccess(input, project.id);
      const sheetIndex =
        input.sheetIndex !== undefined ? integer(input.sheetIndex, 'sheetIndex', 0, 10_000) : undefined;
      const maxRows = input.maxRows !== undefined ? integer(input.maxRows, 'maxRows', 1, 10_000) : undefined;
      const maxCols = input.maxCols !== undefined ? integer(input.maxCols, 'maxCols', 1, 10_000) : undefined;
      const rowOffset = input.rowOffset !== undefined ? integer(input.rowOffset, 'rowOffset', 0, 1_048_575) : undefined;
      const colOffset = input.colOffset !== undefined ? integer(input.colOffset, 'colOffset', 0, 16_383) : undefined;
      return readProjectSpreadsheetSheet(project, {
        relPath,
        sheetIndex,
        maxRows,
        maxCols,
        rowOffset,
        colOffset,
        isRemote: access.isRemote,
        isOwner: access.isOwner,
        canWrite: access.canWrite,
        excludedSubdirs: access.excludedSubdirs,
      });
    },
    'projects.spreadsheet.readCell': async (input) => {
      const project = getProject(text(input.projectId, 'projectId', 200));
      const relPath = text(input.relPath, 'relPath', 600);
      const access = resolveCallerAccess(input, project.id);
      return readProjectSpreadsheetCell(project, {
        relPath,
        sheetIndex: integer(input.sheetIndex, 'sheetIndex', 0, 10_000),
        row: integer(input.row, 'row', 0, 1_048_575),
        col: integer(input.col, 'col', 0, 16_383),
        isOwner: access.isOwner,
        canWrite: access.canWrite,
        excludedSubdirs: access.excludedSubdirs,
      });
    },
    'projects.spreadsheet.editCell': async (input) => {
      const project = getProject(text(input.projectId, 'projectId', 200));
      const relPath = text(input.relPath, 'relPath', 600);
      const access = resolveCallerAccess(input, project.id);
      if (!access.canWrite) {
        throw new HostError('FORBIDDEN', {
          reason: 'Project collaborate permission is required to edit spreadsheets.',
        });
      }
      if (typeof input.input !== 'string') {
        throw new HostError('INVALID_FIELD', {
          field: 'input',
          expected: 'string',
          reason: 'Expected a string cell value.',
        });
      }
      const rawCellInput = input.input;
      const expectedSha256 = optionalText(input.expectedSha256, 'expectedSha256', 128);
      const res = await editProjectSpreadsheetCell(project, {
        relPath,
        sheetIndex: integer(input.sheetIndex, 'sheetIndex', 0, 10_000),
        row: integer(input.row, 'row', 0, 1_048_575),
        col: integer(input.col, 'col', 0, 16_383),
        input: rawCellInput,
        expectedSha256,
        isRemote: access.isRemote,
        isOwner: access.isOwner,
        canWrite: access.canWrite,
        excludedSubdirs: access.excludedSubdirs,
        dataRoot,
        nowMs: nowFn(),
        onBeforeDiskWrite: (canonicalRel) => {
          projectWatcher.markInternalWrite(project.id, canonicalRel);
        },
      });
      if (res.applied) {
        indexAndEnqueueFile(project, res.relPath);
        notify();
      }
      return res;
    },
    'projects.files.trash': async (input) => {
      const project = getProject(text(input.projectId, 'projectId', 200));
      const access = resolveCallerAccess(input, project.id);
      const relPath = text(input.relPath, 'relPath', 600);
      projectWatcher.markInternalWrite(project.id, relPath);
      const res = await trashProjectEntry(
        project,
        {
          relPath,
          isOwner: access.isOwner,
          excludedSubdirs: access.excludedSubdirs,
        },
        trashItem,
      );
      receipts.record(project, access, 'trash', res.relPath, res.relPath);
      removeSingleProjectFileIndex(store, project.id, res.relPath);
      invalidateProjectIndexCache(project.id);
      notify();
      return res;
    },
    'projects.files.togglePin': (input) => {
      const projectId = text(input.projectId, 'projectId', 200);
      assertProjectManagerDirectOrigin(input, projectId);
      const project = getProject(projectId);
      const res = togglePinnedProjectFile(project, text(input.relPath, 'relPath', 600));
      notify();
      return res;
    },
    'projects.files.commitUpload': (input) => {
      const project = getProject(text(input.projectId, 'projectId', 200));
      const access = resolveCallerAccess(input, project.id);
      const fileName = text(input.fileName ?? input.name, 'fileName', 200);
      const rawBytes = Buffer.isBuffer(input.bytes)
        ? input.bytes
        : typeof input.base64 === 'string' && input.base64.length > 0
          ? Buffer.from(input.base64, 'base64')
          : Buffer.alloc(0);
      const targetRelDir =
        input.targetRelDir === '' ? '' : typeof input.targetRelDir === 'string' ? input.targetRelDir : undefined;
      const res = saveProjectUploadedFile(project, {
        bytes: rawBytes,
        fileName,
        targetRelDir,
        isOwner: access.isOwner,
        excludedSubdirs: access.excludedSubdirs,
      });
      projectWatcher.markInternalWrite(project.id, res.relPath);
      indexAndEnqueueFile(project, res.relPath);
      notify();
      return res;
    },
    'projects.files.updateFrontmatter': (input) => {
      const project = getProject(text(input.projectId, 'projectId', 200));
      const relPath = text(input.relPath, 'relPath', 600);
      const rawPatch = input.patch;
      if (!rawPatch || typeof rawPatch !== 'object' || Array.isArray(rawPatch)) {
        throw new HostError('INVALID_FIELD', { field: 'patch' });
      }
      const expectedSha256 = optionalText(input.expectedSha256, 'expectedSha256', 128);
      const access = resolveCallerAccess(input, project.id);
      projectWatcher.markInternalWrite(project.id, relPath);
      const res = updateProjectFileFrontmatter(project, {
        relPath,
        patch: rawPatch as Record<string, ProjectFrontmatterValue | null | undefined>,
        expectedSha256,
        isRemote: access.isRemote,
        isOwner: access.isOwner,
        excludedSubdirs: access.excludedSubdirs,
        dataRoot,
      });
      indexAndEnqueueFile(project, res.relPath);
      notify();
      return res;
    },
    'projects.files.saveAsset': (input) => {
      const project = getProject(text(input.projectId, 'projectId', 200));
      const access = resolveCallerAccess(input, project.id);
      const dataBase64 = typeof input.dataBase64 === 'string' ? input.dataBase64 : '';
      const res = saveProjectAsset(project, {
        currentRelPath: optionalText(input.currentRelPath, 'currentRelPath', 600),
        fileName: optionalText(input.fileName, 'fileName', 160),
        dataBase64,
        isRemote: access.isRemote,
        isOwner: access.isOwner,
        excludedSubdirs: access.excludedSubdirs,
      });
      projectWatcher.markInternalWrite(project.id, res.relPath);
      indexAndEnqueueFile(project, res.relPath);
      notify();
      return res;
    },
    'projects.files.importLocal': (input) => {
      assertOwnerDirectOrigin(input);
      const pid = text(input.projectId, 'projectId', 200);
      const access = resolveCallerAccess(input, pid);
      if (access.isRemote) {
        throw new HostError('FORBIDDEN', { reason: 'Local file import is only available on the host desktop.' });
      }
      const project = getProject(pid);
      const sourcePaths = Array.isArray(input.sourcePaths)
        ? input.sourcePaths.filter((p): p is string => typeof p === 'string')
        : [];
      const res = importLocalProjectFiles(project, {
        sourcePaths,
        targetParentRelDir: optionalText(input.targetParentRelDir, 'targetParentRelDir', 600),
      });
      for (const item of res.imported) {
        projectWatcher.markInternalWrite(project.id, item.relPath);
        indexAndEnqueueFile(project, item.relPath);
      }
      notify();
      return res;
    },
    'projects.files.preview': (input) => {
      const project = getProject(text(input.projectId, 'projectId', 200));
      const relPath = text(input.relPath, 'relPath', 600);
      const access = resolveCallerAccess(input, project.id);
      const requestedChapter =
        typeof input.chapter === 'number' && Number.isFinite(input.chapter) && input.chapter >= 1
          ? Math.floor(input.chapter)
          : undefined;
      return previewProjectFile(project, relPath, {
        requestedSheet: optionalText(input.sheet, 'sheet', 160),
        ...(requestedChapter !== undefined ? { requestedChapter } : {}),
        isRemote: access.isRemote,
        excludedSubdirs: access.excludedSubdirs,
      });
    },
    'projects.files.renderHtml': async (input) => {
      const project = getProject(text(input.projectId, 'projectId', 200));
      const relPath = text(input.relPath, 'relPath', 600);
      const draftHtml = typeof input.draftHtml === 'string' ? input.draftHtml : undefined;
      const preferDeferredAssets = input.preferDeferredAssets === true;
      const access = resolveCallerAccess(input, project.id);
      return bundleProjectHtmlPreviewAsync(project, relPath, {
        draftHtml,
        isRemote: access.isRemote,
        preferDeferredAssets,
        excludedSubdirs: access.excludedSubdirs,
        dataRoot,
      });
    },
    'projects.files.backlinks': (input) => {
      const project = getProject(text(input.projectId, 'projectId', 200));
      const relPath = text(input.relPath, 'relPath', 600);
      const access = resolveCallerAccess(input, project.id);
      return {
        backlinks: listProjectBacklinks(store, project, relPath, {
          excludedSubdirs: access.excludedSubdirs,
          dataRoot,
        }),
      };
    },
    'projects.files.propertiesSummary': (input) => {
      const project = getProject(text(input.projectId, 'projectId', 200));
      const access = resolveCallerAccess(input, project.id);
      return getProjectPropertiesSummary(store, project, {
        excludedSubdirs: access.excludedSubdirs,
        dataRoot,
      });
    },
    'projects.search': (input) => {
      const project = getProject(text(input.projectId, 'projectId', 200));
      const access = resolveCallerAccess(input, project.id);
      const query = optionalText(input.query, 'query', 240) ?? '';
      const dirPrefix = optionalText(input.dirPrefix, 'dirPrefix', 400);
      const ext = optionalText(input.ext, 'ext', 24);
      const dateFrom = optionalText(input.dateFrom, 'dateFrom', 20);
      const dateTo = optionalText(input.dateTo, 'dateTo', 20);
      const limit = typeof input.limit === 'number' && Number.isFinite(input.limit) ? input.limit : undefined;
      const rawKinds = Array.isArray(input.kinds)
        ? input.kinds.filter(
            (k): k is ProjectSearchKind => typeof k === 'string' && VALID_SEARCH_KINDS.has(k as ProjectSearchKind),
          )
        : undefined;
      const properties =
        input.properties && typeof input.properties === 'object' && !Array.isArray(input.properties)
          ? Object.fromEntries(
              Object.entries(input.properties as Record<string, unknown>)
                .filter(([, v]) => typeof v === 'string' && v.trim())
                .map(([k, v]) => [k, String(v).trim()]),
            )
          : undefined;
      if (input.mode !== undefined && !['quick', 'body', 'all'].includes(String(input.mode))) {
        throw new HostError('INVALID_FIELD', { field: 'mode' });
      }
      const paths = (field: string, max: number) => {
        const raw = input[field];
        if (raw === undefined) return;
        if (!Array.isArray(raw) || raw.length > max) throw new HostError('INVALID_FIELD', { field });
        return raw.map((item) => {
          const value = text(item, field, 1024).replaceAll('\\', '/').replace(/\/+$/, '');
          if (value.split('/').some((s) => !s || s === '.' || s === '..'))
            throw new HostError('INVALID_FIELD', { field });
          return value;
        });
      };
      const searchArgs = {
        mode: input.mode as import('../../../shared/projects').ProjectSearchMode | undefined,
        cursor: optionalText(input.cursor, 'cursor', 120),
        dirPrefixes: paths('dirPrefixes', 12),
        recentPaths: paths('recentPaths', 64),
        principalId: access.principalId,
        aclVersion: access.aclVersion,
        project,
        query,
        dirPrefix,
        ext,
        ...(dateFrom ? { dateFrom } : {}),
        ...(dateTo ? { dateTo } : {}),
        kinds: rawKinds,
        limit,
        properties,
        excludedSubdirs: access.excludedSubdirs,
      };
      if (
        !searchArgs.mode &&
        !searchArgs.dirPrefixes &&
        !searchArgs.cursor &&
        query.trim() &&
        projectIndexer.isSemanticSearchEnabled()
      ) {
        return projectIndexer.searchHybrid(searchArgs);
      }
      return projectIndexer.search(searchArgs);
    },
    'projects.index.rebuild': (input) => {
      const projectId = text(input.projectId, 'projectId', 200);
      assertProjectManagerDirectOrigin(input, projectId);
      const project = getProject(projectId);
      const res = syncProjectIndex(store, project, { force: true, nowMs: nowFn(), dataRoot });
      projectIndexer.enqueueSemanticProject(project.id);
      return res;
    },
    'projects.watchStart': (input) => {
      const project = getProject(text(input.projectId, 'projectId', 200));
      const access = resolveCallerAccess(input, project.id);
      let ownedCount = 0;
      for (const [wid, entry] of [...watchOwners.entries()]) {
        if (!projectWatcher.hasWatchId(wid)) {
          watchOwners.delete(wid);
          continue;
        }
        if (entry.principalId === access.principalId) ownedCount += 1;
      }
      if (ownedCount >= MAX_WATCHES_PER_PRINCIPAL) {
        throw new HostError('LIMIT_EXCEEDED', { resource: 'projectWatchers', limit: MAX_WATCHES_PER_PRINCIPAL });
      }
      const origin = input.origin && typeof input.origin === 'object' ? (input.origin as Data) : undefined;
      const originDeviceId =
        typeof origin?.deviceId === 'string' && origin.deviceId.trim() ? origin.deviceId.trim() : undefined;
      const ownerKey = originDeviceId
        ? `remote:${originDeviceId}`
        : optionalText(input._watchOwnerKey, '_watchOwnerKey', 128);
      projectIndexer.scheduleFullIndex(project);
      const started = projectWatcher.start(project.id, project.rootPath, ownerKey);
      if (started.active && started.watchId) {
        watchOwners.set(started.watchId, { projectId: project.id, principalId: access.principalId });
      }
      return { ...started, projectId: project.id };
    },
    'projects.watchStop': (input) => {
      const projectId = optionalText(input.projectId, 'projectId', 200);
      const watchId = optionalText(input.watchId, 'watchId', 200) ?? '';
      if (!watchId) return { stopped: false };
      const owner = watchOwners.get(watchId);
      if (!owner) return projectWatcher.stop(watchId);
      const access = resolveCallerAccess(input, projectId ?? owner.projectId);
      if (projectId && owner.projectId !== projectId) {
        throw new HostError('FORBIDDEN', { reason: 'Watch token does not belong to this project.' });
      }
      if (!access.isOwner && owner.principalId !== access.principalId) {
        throw new HostError('FORBIDDEN', { reason: 'Cannot stop a watcher owned by another principal.' });
      }
      watchOwners.delete(watchId);
      return projectWatcher.stop(watchId);
    },
  };
}
