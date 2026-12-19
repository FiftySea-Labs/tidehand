import { existsSync, statSync } from 'node:fs';
import { HostError, type Data, type Handlers, type Store } from '../../../shared/host';
import type {
  ProjectFileFilterKind,
  ProjectFileSortMode,
  ProjectFrontmatterValue,
  ProjectRecord,
} from '../../../shared/projects';
import { classifyProjectFileCapability, readProjectImmutableDirsSync } from '../../policy/project-scope';
import { optionalText, text } from '../common';
import {
  importLocalProjectFiles,
  moveProjectEntry,
  previewProjectFile,
  saveProjectAsset,
  updateProjectFileFrontmatter,
} from './file-ops';
import {
  createProjectEntry,
  listProjectDir,
  readProjectFile,
  renameProjectEntry,
  resolveSafeProjectPath,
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
  searchProject,
  syncProjectIndex,
} from './indexer';

export interface ProjectFileHandlersDeps {
  store: Store;
  getProject: (id: string) => ProjectRecord;
  resolveCallerAccess: (
    input: Data,
    projectId: string,
  ) => { isRemote: boolean; principalId: string; isOwner: boolean; canWrite: boolean };
  assertOwnerDirectOrigin: (input: Data) => string;
  nowFn: () => number;
  notify: () => void;
  trashItem?: (targetPath: string) => Promise<void>;
  projectWatchers: {
    start: (dir: string) => { watchId: string; active: boolean };
    stop: (watchId: string) => { stopped: boolean };
  };
}

/**
 * Registers all `projects.files.*`, `projects.search`, `projects.index.*`, and `projects.watch*` RPC handlers.
 */
export function createProjectFileHandlers(deps: ProjectFileHandlersDeps): Handlers {
  const { store, getProject, resolveCallerAccess, assertOwnerDirectOrigin, nowFn, notify, trashItem, projectWatchers } =
    deps;

  return {
    'projects.files.classify': (input) => {
      const project = getProject(text(input.projectId, 'projectId', 200));
      const { realRoot, relPath, absPath } = resolveSafeProjectPath(
        project.rootPath,
        text(input.relPath, 'relPath', 600),
      );
      const access = resolveCallerAccess(input, project.id);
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
      return listProjectDir(project, {
        relDir: optionalText(input.relDir, 'relDir', 600),
        filter:
          filterRaw === 'md' || filterRaw === 'pdf' || filterRaw === 'media' || filterRaw === 'sheet'
            ? filterRaw
            : 'all',
        sort: sortRaw === 'recent' ? 'recent' : 'name',
        isRemote: access.isRemote,
        canWrite: access.canWrite,
        includeFrontmatter: input.includeFrontmatter === true,
      });
    },
    'projects.files.read': (input) => {
      const project = getProject(text(input.projectId, 'projectId', 200));
      const relPath = text(input.relPath, 'relPath', 600);
      const access = resolveCallerAccess(input, project.id);
      return readProjectFile(project, relPath, {
        isRemote: access.isRemote,
        canWrite: access.canWrite,
      });
    },
    'projects.files.write': (input) => {
      const project = getProject(text(input.projectId, 'projectId', 200));
      const relPath = text(input.relPath, 'relPath', 600);
      const content = typeof input.content === 'string' ? input.content : '';
      const expectedSha256 =
        input.expectedSha256 === '' ? '' : optionalText(input.expectedSha256, 'expectedSha256', 128);
      const access = resolveCallerAccess(input, project.id);
      const res = writeProjectFile(project, {
        relPath,
        content,
        expectedSha256,
        autoTouchFrontmatter: input.autoTouchFrontmatter === true,
        isRemote: access.isRemote,
        isOwner: access.isOwner,
      });
      indexSingleProjectFile(store, project, res.relPath, nowFn());
      notify();
      return res;
    },
    'projects.files.createEntry': (input) => {
      const project = getProject(text(input.projectId, 'projectId', 200));
      const kindRaw = text(input.kind, 'kind', 24);
      if (kindRaw !== 'md' && kindRaw !== 'thesis' && kindRaw !== 'csv' && kindRaw !== 'folder') {
        throw new HostError('INVALID_FIELD', { field: 'kind' });
      }
      const access = resolveCallerAccess(input, project.id);
      const res = createProjectEntry(project, {
        parentRelDir: optionalText(input.parentRelDir, 'parentRelDir', 600),
        name: text(input.name, 'name', 160),
        kind: kindRaw,
        initialContent: typeof input.initialContent === 'string' ? input.initialContent : undefined,
        isRemote: access.isRemote,
        isOwner: access.isOwner,
      });
      if (res.kind === 'file') {
        indexSingleProjectFile(store, project, res.relPath, nowFn());
      }
      notify();
      return res;
    },
    'projects.files.rename': (input) => {
      const project = getProject(text(input.projectId, 'projectId', 200));
      const access = resolveCallerAccess(input, project.id);
      const res = renameProjectEntry(project, {
        relPath: text(input.relPath, 'relPath', 600),
        newName: text(input.newName, 'newName', 160),
        isOwner: access.isOwner,
      });
      removeSingleProjectFileIndex(store, project.id, res.oldRelPath);
      indexSingleProjectFile(store, project, res.newRelPath, nowFn());
      invalidateProjectIndexCache(project.id);
      notify();
      return res;
    },
    'projects.files.move': (input) => {
      const project = getProject(text(input.projectId, 'projectId', 200));
      const access = resolveCallerAccess(input, project.id);
      const res = moveProjectEntry(project, {
        relPath: text(input.relPath, 'relPath', 600),
        targetParentRelDir: optionalText(input.targetParentRelDir, 'targetParentRelDir', 600),
        isOwner: access.isOwner,
      });
      removeSingleProjectFileIndex(store, project.id, res.oldRelPath);
      indexSingleProjectFile(store, project, res.newRelPath, nowFn());
      invalidateProjectIndexCache(project.id);
      notify();
      return res;
    },
    'projects.files.trash': async (input) => {
      const project = getProject(text(input.projectId, 'projectId', 200));
      const access = resolveCallerAccess(input, project.id);
      const res = await trashProjectEntry(
        project,
        {
          relPath: text(input.relPath, 'relPath', 600),
          isOwner: access.isOwner,
        },
        trashItem,
      );
      removeSingleProjectFileIndex(store, project.id, res.relPath);
      invalidateProjectIndexCache(project.id);
      notify();
      return res;
    },
    'projects.files.togglePin': (input) => {
      assertOwnerDirectOrigin(input);
      const project = getProject(text(input.projectId, 'projectId', 200));
      const res = togglePinnedProjectFile(project, text(input.relPath, 'relPath', 600));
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
      const res = updateProjectFileFrontmatter(project, {
        relPath,
        patch: rawPatch as Record<string, ProjectFrontmatterValue | null | undefined>,
        expectedSha256,
        isRemote: access.isRemote,
        isOwner: access.isOwner,
      });
      indexSingleProjectFile(store, project, res.relPath, nowFn());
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
      });
      indexSingleProjectFile(store, project, res.relPath, nowFn());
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
        indexSingleProjectFile(store, project, item.relPath, nowFn());
      }
      notify();
      return res;
    },
    'projects.files.preview': (input) => {
      const project = getProject(text(input.projectId, 'projectId', 200));
      const relPath = text(input.relPath, 'relPath', 600);
      const access = resolveCallerAccess(input, project.id);
      return previewProjectFile(project, relPath, {
        requestedSheet: optionalText(input.sheet, 'sheet', 160),
        isRemote: access.isRemote,
      });
    },
    'projects.files.backlinks': (input) => {
      const project = getProject(text(input.projectId, 'projectId', 200));
      const relPath = text(input.relPath, 'relPath', 600);
      return { backlinks: listProjectBacklinks(store, project, relPath) };
    },
    'projects.files.propertiesSummary': (input) => {
      const project = getProject(text(input.projectId, 'projectId', 200));
      return getProjectPropertiesSummary(store, project);
    },
    'projects.search': (input) => {
      const project = getProject(text(input.projectId, 'projectId', 200));
      const query = optionalText(input.query, 'query', 240) ?? '';
      const dirPrefix = optionalText(input.dirPrefix, 'dirPrefix', 400);
      const ext = optionalText(input.ext, 'ext', 24);
      const limit = typeof input.limit === 'number' ? input.limit : undefined;
      const properties =
        input.properties && typeof input.properties === 'object' && !Array.isArray(input.properties)
          ? Object.fromEntries(
              Object.entries(input.properties as Record<string, unknown>)
                .filter(([, v]) => typeof v === 'string' && v.trim())
                .map(([k, v]) => [k, String(v).trim()]),
            )
          : undefined;
      return searchProject(store, project, { query, dirPrefix, ext, limit, properties });
    },
    'projects.index.rebuild': (input) => {
      assertOwnerDirectOrigin(input);
      const project = getProject(text(input.projectId, 'projectId', 200));
      return syncProjectIndex(store, project, { force: true, nowMs: nowFn() });
    },
    'projects.watchStart': (input) => {
      const project = getProject(text(input.projectId, 'projectId', 200));
      return projectWatchers.start(project.rootPath);
    },
    'projects.watchStop': (input) => {
      const watchId = optionalText(input.watchId, 'watchId', 200) ?? '';
      return projectWatchers.stop(watchId);
    },
  };
}
