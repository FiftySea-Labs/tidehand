import { resolveProjectFileLinkCandidate } from '@tidehand/composer-kit';
import type {
  MobileProjectBacklinkEntry,
  MobileProjectConversationSummary,
  MobileProjectDirResponse,
  MobileProjectFileReadResult,
} from './projectClient';

export interface OpenProjectLocalLinkParams {
  rawPath: string;
  projectId?: string;
  folderLabel?: string;
  projectRootPath?: string;
  isOnline: boolean;
  supportsV2: boolean;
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
  }) => void;
  onOpenedDir: (relDir: string, dirData: MobileProjectDirResponse) => void;
}

function isDirectoryReadError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /INVALID_FIELD|Path is not a file|INVALID_DIRECTORY|EISDIR|IS_A_DIRECTORY|NOT_A_FILE/i.test(msg);
}

/**
 * Resolves a clicked `file://` or project-relative link inside a Project chat and
 * navigates directly into the Project's file viewer or directory browser.
 *
 * Returns `true` when the link opened in-app, or `false` so the caller can gracefully
 * fall back to copying the path without displaying an error dialog.
 */
export async function openProjectLocalLink(params: OpenProjectLocalLinkParams): Promise<boolean> {
  const { projectId, isOnline, supportsV2 } = params;
  if (!projectId || !isOnline) return false;

  const candidate = resolveProjectFileLinkCandidate({
    rawPath: params.rawPath,
    projectRootPath: params.projectRootPath,
    folderLabel: params.folderLabel,
  });
  if (!candidate) return false;

  const tryOpenDir = async (relDir: string): Promise<boolean> => {
    try {
      const dir = await params.listProjectDir({
        projectId,
        relDir,
        ...(params.dirFilter ? { filter: params.dirFilter } : {}),
        ...(params.dirSort ? { sort: params.dirSort } : {}),
        ...(params.includeFrontmatter ? { includeFrontmatter: true } : {}),
      });
      params.onOpenedDir(dir.relDir ?? relDir, dir);
      return true;
    } catch {
      return false;
    }
  };

  if (candidate.isExplicitDir || !candidate.relPath) {
    return tryOpenDir(candidate.relPath);
  }

  try {
    const file = await params.readProjectFile(projectId, candidate.relPath);
    const [relatedConvs, backlinks] = await Promise.all([
      params.listProjectConversations({ projectId, relPath: file.relPath }).catch(() => []),
      supportsV2 ? params.listProjectBacklinks(projectId, file.relPath).catch(() => []) : Promise.resolve([]),
    ]);
    params.onOpenedFile({ file, relatedConvs, backlinks });
    return true;
  } catch (err) {
    if (isDirectoryReadError(err)) {
      return tryOpenDir(candidate.relPath);
    }
    // Some hosts return INVALID_FIELD or FILE_NOT_FOUND when reading a directory path without trailing slash;
    // probe listProjectDir only if the basename has no file extension.
    const lastSeg = candidate.relPath.split('/').pop() ?? '';
    if (lastSeg && !lastSeg.includes('.')) {
      return tryOpenDir(candidate.relPath);
    }
    return false;
  }
}
