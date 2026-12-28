import { resolveProjectFileLinkCandidate } from '@tidehand/composer-kit';
import type { MobileProjectResolveFileResult } from '../files/diffAndFilesStore';
import type {
  MobileProjectBacklinkEntry,
  MobileProjectConversationSummary,
  MobileProjectDirResponse,
  MobileProjectFileReadResult,
} from './projectClient';
import { getSharedProjectOfflineCache, type ProjectCacheSecurityFence } from './projectOfflineCache';

export interface OpenProjectLocalLinkParams {
  rawPath: string;
  projectId?: string;
  sessionId?: string;
  folderLabel?: string;
  projectRootPath?: string;
  cacheFence?: ProjectCacheSecurityFence | null;
  isOnline: boolean;
  supportsV2: boolean;
  supportsWorkspacePreviewV1?: boolean;
  resolveProjectFile?: (params: {
    projectId: string;
    query: string;
    sessionId?: string;
  }) => Promise<MobileProjectResolveFileResult>;
  readProjectFile: (projectId: string, relPath: string) => Promise<MobileProjectFileReadResult>;
  listProjectDir: (input: {
    projectId: string;
    relDir?: string;
    filter?: 'all' | 'md' | 'pdf' | 'media' | 'sheet';
    sort?: 'name' | 'recent';
    includeFrontmatter?: boolean;
  }) => Promise<MobileProjectDirResponse>;
  dirFilter?: 'all' | 'md' | 'pdf' | 'media' | 'sheet';
  dirSort?: 'name' | 'recent';
  includeFrontmatter?: boolean;
  listProjectConversations: (input: {
    projectId: string;
    relPath?: string;
  }) => Promise<MobileProjectConversationSummary[]>;
  listProjectBacklinks: (projectId: string, relPath: string) => Promise<MobileProjectBacklinkEntry[]>;
  onOpenedFile: (result: {
    file: MobileProjectFileReadResult;
    relatedConvs: MobileProjectConversationSummary[];
    backlinks: MobileProjectBacklinkEntry[];
    offline?: boolean;
    lineStart?: number;
    lineEnd?: number;
  }) => void;
  onOpenedDir: (relDir: string, dirData: MobileProjectDirResponse, offline?: boolean) => void;
  onAmbiguousCandidates?: (params: {
    queryName: string;
    candidates: Array<{ displayPath: string; relativePath: string }>;
    lineStart?: number;
    lineEnd?: number;
  }) => void;
}

function isDirectoryReadError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /INVALID_FIELD|Path is not a file|INVALID_DIRECTORY|EISDIR|IS_A_DIRECTORY|NOT_A_FILE/i.test(msg);
}

/**
 * Resolves a clicked `file://`, `sandbox:/`, bare filename, or project-relative link inside
 * a Project chat and navigates directly into the Project's file viewer or directory browser.
 *
 * - Offline: checks `projectOfflineCache` before failing so cached project docs open cleanly.
 * - Online: prefers host `projects.files.resolve` (resolving bare filenames inside subdirectories
 *   and surfacing multi-match ambiguity) before falling back to direct candidate probes.
 * - Returns `false` when the target is outside the project so the caller can seamlessly open
 *   an outside-project modal preview without disturbing the active project file or draft.
 */
export async function openProjectLocalLink(params: OpenProjectLocalLinkParams): Promise<boolean> {
  const { projectId, isOnline, supportsV2, cacheFence } = params;
  if (!projectId) return false;

  const candidate = resolveProjectFileLinkCandidate({
    rawPath: params.rawPath,
    projectRootPath: params.projectRootPath,
    folderLabel: params.folderLabel,
  });

  // 1. Offline mode: check persisted offline cache directly for cached project files/dirs.
  if (!isOnline) {
    if (!candidate || !cacheFence) return false;
    const cache = getSharedProjectOfflineCache();
    if (!cache) return false;
    if (candidate.isExplicitDir || !candidate.relPath) {
      const cachedDir = await cache.readDir(cacheFence, projectId, candidate.relPath).catch(() => null);
      if (!cachedDir) return false;
      params.onOpenedDir(cachedDir.relDir ?? candidate.relPath, cachedDir, true);
      return true;
    }
    const cachedFile = await cache.readFile(cacheFence, projectId, candidate.relPath).catch(() => null);
    if (!cachedFile) return false;
    params.onOpenedFile({
      file: cachedFile,
      relatedConvs: [],
      backlinks: [],
      offline: true,
      lineStart: candidate.lineNumber,
      lineEnd: candidate.lineEnd,
    });
    return true;
  }

  const tryOpenDir = async (relDir: string): Promise<boolean> => {
    try {
      const dir = await params.listProjectDir({
        projectId,
        relDir,
        ...(params.dirFilter ? { filter: params.dirFilter } : {}),
        ...(params.dirSort ? { sort: params.dirSort } : {}),
        ...(params.includeFrontmatter ? { includeFrontmatter: true } : {}),
      });
      params.onOpenedDir(dir.relDir ?? relDir, dir, false);
      return true;
    } catch {
      return false;
    }
  };

  const openFileRel = async (relPath: string, lineStart?: number, lineEnd?: number): Promise<boolean> => {
    try {
      const file = await params.readProjectFile(projectId, relPath);
      const [relatedConvs, backlinks] = await Promise.all([
        params.listProjectConversations({ projectId, relPath: file.relPath }).catch(() => []),
        supportsV2 ? params.listProjectBacklinks(projectId, file.relPath).catch(() => []) : Promise.resolve([]),
      ]);
      params.onOpenedFile({ file, relatedConvs, backlinks, offline: false, lineStart, lineEnd });
      return true;
    } catch (err) {
      if (isDirectoryReadError(err)) {
        return tryOpenDir(relPath);
      }
      const lastSeg = relPath.split('/').pop() ?? '';
      if (lastSeg && !lastSeg.includes('.')) {
        return tryOpenDir(relPath);
      }
      return false;
    }
  };

  // 2. Online with `projects.files.resolve`: handles subdirectory bare filenames & ambiguity.
  if (params.supportsWorkspacePreviewV1 && params.resolveProjectFile) {
    try {
      const resolved = await params.resolveProjectFile({
        projectId,
        query: params.rawPath,
        ...(params.sessionId ? { sessionId: params.sessionId } : {}),
      });
      if (resolved.ambiguous && resolved.candidates && resolved.candidates.length > 0 && params.onAmbiguousCandidates) {
        const queryName = params.rawPath.split(/[\\/]/).filter(Boolean).pop() ?? params.rawPath;
        params.onAmbiguousCandidates({
          queryName,
          candidates: resolved.candidates,
          lineStart: resolved.lineStart,
          lineEnd: resolved.lineEnd,
        });
        return true;
      }
      if (resolved.found && typeof resolved.relPath === 'string') {
        if (resolved.entryKind === 'directory' || !resolved.relPath) {
          return tryOpenDir(resolved.relPath);
        }
        return openFileRel(resolved.relPath, resolved.lineStart, resolved.lineEnd);
      }
      // Explicitly not found inside project -> let caller fall back to outside-project preview.
      return false;
    } catch {
      // Fall through to legacy direct candidate probe.
    }
  }

  if (!candidate) return false;
  if (candidate.isExplicitDir || !candidate.relPath) {
    return tryOpenDir(candidate.relPath);
  }
  return openFileRel(candidate.relPath, candidate.lineNumber, candidate.lineEnd);
}
