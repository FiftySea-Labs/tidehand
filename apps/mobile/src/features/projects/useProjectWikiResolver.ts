import { resolveProjectRelativeHref } from '@tidehand/composer-kit';
import { useCallback } from 'react';
import { mobileToast } from '../../components/toast';
import { tMobile, type MobileLanguage } from '../../i18n';
import type { MobileProjectDirResponse, MobileProjectFileReadResult, MobileProjectSearchResult } from './projectClient';
import { matchProjectWikiCandidate, normalizeProjectWikiTarget } from './projectMarkdownHelpers';

export function useProjectWikiResolver(params: {
  projectId?: string;
  openedFile: MobileProjectFileReadResult | null;
  dirData: MobileProjectDirResponse | null;
  supportsV2: boolean;
  isOnline: boolean;
  language: MobileLanguage;
  searchProject: (input: { projectId: string; query: string; limit?: number }) => Promise<MobileProjectSearchResult>;
  readProjectFile: (projectId: string, relPath: string) => Promise<MobileProjectFileReadResult>;
  confirmLeaveIfDirty: (fn: () => void) => void;
  openFileRelPath: (relPath: string, createIfMissing: boolean) => Promise<unknown>;
}) {
  const {
    projectId,
    openedFile,
    dirData,
    supportsV2,
    isOnline,
    language,
    searchProject,
    readProjectFile,
    confirmLeaveIfDirty,
    openFileRelPath,
  } = params;

  return useCallback(
    async (rawTarget: string) => {
      if (!projectId) return;
      const { pathTarget } = normalizeProjectWikiTarget(rawTarget);
      if (!pathTarget) return;

      const dirFilePaths = [
        ...(dirData?.entries ?? []).filter((e) => e.kind === 'file').map((e) => e.relPath),
        ...(dirData?.pinnedEntries ?? []).filter((e) => e.kind === 'file').map((e) => e.relPath),
      ];
      const directRel = openedFile ? resolveProjectRelativeHref(openedFile.relPath, pathTarget) : pathTarget;
      const localMatch =
        (directRel ? matchProjectWikiCandidate(directRel, dirFilePaths) : null) ??
        matchProjectWikiCandidate(pathTarget, dirFilePaths);
      if (localMatch) {
        confirmLeaveIfDirty(() => void openFileRelPath(localMatch, false));
        return;
      }

      if (supportsV2 && isOnline) {
        try {
          const res = await searchProject({ projectId, query: pathTarget, limit: 15 });
          const searchPaths = (res.files ?? []).map((f) => f.relPath);
          const matched = matchProjectWikiCandidate(pathTarget, searchPaths) ?? res.files?.[0]?.relPath ?? null;
          if (matched) {
            confirmLeaveIfDirty(() => void openFileRelPath(matched, false));
            return;
          }
        } catch {
          // Fall through to direct candidate probe below.
        }
      }

      const fallbackRel = directRel ?? pathTarget;
      const withExt = /\.[a-z0-9]{1,8}$/i.test(fallbackRel) ? fallbackRel : `${fallbackRel}.md`;
      try {
        await readProjectFile(projectId, withExt);
        confirmLeaveIfDirty(() => void openFileRelPath(withExt, false));
      } catch {
        mobileToast.info(tMobile(language, 'mobile.projects.wikiLinkNotFound', { target: rawTarget }));
      }
    },
    [
      confirmLeaveIfDirty,
      dirData?.entries,
      dirData?.pinnedEntries,
      isOnline,
      language,
      openFileRelPath,
      openedFile,
      projectId,
      readProjectFile,
      searchProject,
      supportsV2,
    ],
  );
}
