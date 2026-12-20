import { detectExternalHtmlResources } from '@tidehand/remote-protocol';
import { createMemo, createSignal } from 'solid-js';
import { createHostQuery, invoke } from '../../app/host';
import { toast } from '../../ui/toast';
import type { ProjectActiveSelection, ProjectFileReadResult } from './live-types';
import { isHtmlFileExt, type DocStageMode } from './project-file-utils';

export interface ProjectHtmlRenderPayload {
  relPath: string;
  name: string;
  html: string;
  bytes: number;
  truncated: boolean;
  inlinedAssetCount: number;
  inlinedRelPaths?: string[];
  missingLocalAssets: string[];
  blockedExternalCount: number;
  blockedExternalOrigins: string[];
}

const SIBLING_ASSET_EXT_RE = /\.(?:css|js|mjs|png|jpe?g|webp|gif|avif|svg|ico|bmp|woff2?|ttf|otf)$/i;

function parentDirOf(relPath: string): string {
  const idx = relPath.lastIndexOf('/');
  return idx === -1 ? '' : relPath.slice(0, idx);
}

/**
 * Encapsulates Desktop Project HTML preview state, bounded host-side relative asset
 * bundling (`projects.files.renderHtml` with graceful fallback), Split draft syncing,
 * sibling-asset delta hot-reload, reload/expand triggers, and ephemeral per-file
 * external-asset opt-in.
 */
export function useProjectHtmlPreview(params: {
  projectId: () => string;
  selection: () => ProjectActiveSelection;
  file: () => ProjectFileReadResult | undefined;
  docMode: () => DocStageMode;
  editDraft: () => string;
  isRemote: () => boolean;
}) {
  const [splitHtmlDraft, setSplitHtmlDraft] = createSignal('');
  const [allowExternalAssets, setAllowExternalAssets] = createSignal(false);
  const [reloadSeq, setReloadSeq] = createSignal(0);
  const [expandSeq, setExpandSeq] = createSignal(0);

  const isHtmlFile = createMemo(() => isHtmlFileExt(params.file()?.ext));

  const renderQuery = createHostQuery<ProjectHtmlRenderPayload>(
    'projects.files.renderHtml',
    () => {
      const sel = params.selection();
      if (sel.kind !== 'file' || !isHtmlFile()) return undefined;
      if (params.docMode() === 'source') return undefined;
      if (params.docMode() === 'split') {
        return {
          projectId: params.projectId(),
          relPath: sel.relPath,
          draftHtml: splitHtmlDraft(),
        };
      }
      return {
        projectId: params.projectId(),
        relPath: sel.relPath,
      };
    },
    false,
  );

  const isOversizedError = createMemo(() => {
    if (!isHtmlFile()) return false;
    const err = renderQuery.error() as { code?: string; message?: string } | undefined;
    if (!err) return false;
    return err.code === 'FILE_TOO_LARGE' || /FILE_TOO_LARGE/.test(err.message ?? '');
  });

  const renderedHtml = createMemo(() => {
    if (!isHtmlFile()) return undefined;
    const bundled = renderQuery.data();
    if (bundled && bundled.relPath === params.selection().relPath) {
      return bundled.html;
    }
    return params.docMode() === 'split' ? splitHtmlDraft() || params.editDraft() : (params.file()?.content ?? '');
  });

  const externalInfo = createMemo(() => {
    if (!isHtmlFile()) return { count: 0, origins: [] as string[] };
    const bundled = renderQuery.data();
    if (bundled && bundled.relPath === params.selection().relPath) {
      return {
        count: bundled.blockedExternalCount ?? 0,
        origins: bundled.blockedExternalOrigins ?? [],
      };
    }
    return detectExternalHtmlResources(renderedHtml() ?? '');
  });

  const inlinedRelPaths = createMemo(() => {
    const bundled = renderQuery.data();
    if (!bundled || bundled.relPath !== params.selection().relPath) return [];
    return bundled.inlinedRelPaths ?? [];
  });

  function shouldRefreshForDelta(changedRelPaths: readonly string[]): boolean {
    if (!isHtmlFile() || changedRelPaths.length === 0) return false;
    const tracked = new Set(inlinedRelPaths());
    if (tracked.size > 0 && changedRelPaths.some((p) => tracked.has(p))) {
      return true;
    }
    const baseDir = parentDirOf(params.selection().relPath);
    return changedRelPaths.some((p) => {
      if (!SIBLING_ASSET_EXT_RE.test(p)) return false;
      return !baseDir || p === baseDir || p.startsWith(`${baseDir}/`);
    });
  }

  function resetForSelection() {
    setAllowExternalAssets(false);
    setSplitHtmlDraft('');
  }

  function refresh() {
    if (isHtmlFile()) renderQuery.refresh();
  }

  function reload() {
    renderQuery.refresh();
    setReloadSeq((v) => v + 1);
  }

  function expand() {
    setExpandSeq((v) => v + 1);
  }

  function openExternal(relPath: string) {
    if (params.isRemote()) return;
    void invoke('projects.files.openExternal', {
      projectId: params.projectId(),
      relPath,
    }).catch((err) => toast.error(String(err)));
  }

  return {
    isHtmlFile,
    isOversizedError,
    renderedHtml,
    externalInfo,
    inlinedRelPaths,
    shouldRefreshForDelta,
    allowExternalAssets,
    setAllowExternalAssets,
    reloadSeq,
    expandSeq,
    setSplitHtmlDraft,
    resetForSelection,
    refresh,
    reload,
    expand,
    openExternal,
  };
}
