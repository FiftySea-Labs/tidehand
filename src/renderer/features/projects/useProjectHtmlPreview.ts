import { detectExternalHtmlResources, type SkippedHtmlAssetInfo } from '@tidehand/remote-protocol';
import { createEffect, createMemo, createSignal, onCleanup, untrack } from 'solid-js';
import { createHostQuery, HostFailure, invoke } from '../../app/host';
import { useResolvedTheme } from '../../theme/context';
import { buildHtmlArtifactThemeCss } from '../../theme/rich-bridge';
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
  skippedAssets?: SkippedHtmlAssetInfo[];
  blockedExternalCount: number;
  blockedExternalOrigins: string[];
}

export interface ProjectHtmlSandboxRegistration {
  id: string;
  url: string;
  relPath: string;
  name: string;
  bytes: number;
  protocolAssetCount: number;
  inlinedAssetCount: number;
  inlinedRelPaths: string[];
  missingLocalAssets: string[];
  skippedAssets: SkippedHtmlAssetInfo[];
  blockedExternalCount: number;
  blockedExternalOrigins: string[];
  truncated: boolean;
}

const SIBLING_ASSET_EXT_RE = /\.(?:css|js|mjs|png|jpe?g|webp|gif|avif|svg|ico|bmp|woff2?|ttf|otf|mp4|webm|mp3|wav)$/i;

function parentDirOf(relPath: string): string {
  const idx = relPath.lastIndexOf('/');
  return idx === -1 ? '' : relPath.slice(0, idx);
}

function extractFailureCode(err: unknown): string {
  if (err instanceof HostFailure) return err.code;
  if (err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string') {
    return (err as { code: string }).code;
  }
  if (err instanceof Error && err.message) return err.message;
  return 'ARTIFACT_UNAVAILABLE';
}

/**
 * Encapsulates Desktop Project HTML preview state using direct main-process protocol
 * registration (`artifactSandbox.registerProjectFile` -> `tidehand-artifact://sandbox/<id>.html`
 * with zero-Base64 `/a/<id>/` local asset streaming on Local Desktop and on-demand E2EE
 * chunk streaming on Remote Desktop), graceful legacy fallback, Split draft syncing,
 * sibling-asset delta hot-reload, explicit view release, and ephemeral external-asset opt-in.
 */
export function useProjectHtmlPreview(params: {
  projectId: () => string;
  selection: () => ProjectActiveSelection;
  file: () => ProjectFileReadResult | undefined;
  docMode: () => DocStageMode;
  editDraft: () => string;
  isRemote: () => boolean;
}) {
  const { resolved: appearanceResolved } = useResolvedTheme();
  const [splitHtmlDraft, setSplitHtmlDraft] = createSignal('');
  const [allowExternalAssets, setAllowExternalAssets] = createSignal(false);
  const [reloadSeq, setReloadSeq] = createSignal(0);
  const [expandSeq, setExpandSeq] = createSignal(0);
  const [sandboxMeta, setSandboxMeta] = createSignal<ProjectHtmlSandboxRegistration>();
  const [sandboxError, setSandboxError] = createSignal<string>();
  const [useLegacyFallback, setUseLegacyFallback] = createSignal(false);

  const isHtmlFile = createMemo(() => isHtmlFileExt(params.file()?.ext));

  let ownedViewId: string | undefined;
  function releaseOwnedView() {
    if (!ownedViewId) return;
    const id = ownedViewId;
    ownedViewId = undefined;
    void invoke('artifactSandbox.releaseView', { id }).catch(() => {});
  }

  onCleanup(() => {
    releaseOwnedView();
  });

  // Direct protocol-backed registration (P1 local / P2 remote desktop bridge).
  createEffect(
    () => ({
      projectId: params.projectId(),
      selKind: params.selection().kind,
      relPath: params.selection().relPath,
      isHtml: isHtmlFile(),
      mode: params.docMode(),
      draft: params.docMode() === 'split' ? splitHtmlDraft() : undefined,
      allowExternal: allowExternalAssets(),
      seq: reloadSeq(),
      legacy: useLegacyFallback(),
      fileMtime: params.file()?.mtimeMs,
    }),
    ({ projectId, selKind, relPath, isHtml, mode, draft, allowExternal, legacy }) => {
      if (legacy || selKind !== 'file' || !isHtml || mode === 'source' || !relPath) {
        releaseOwnedView();
        setSandboxMeta(undefined);
        setSandboxError(undefined);
        return;
      }
      let cancelled = false;
      setSandboxError(undefined);
      const initialCss = buildHtmlArtifactThemeCss(untrack(appearanceResolved));
      void invoke<ProjectHtmlSandboxRegistration>('artifactSandbox.registerProjectFile', {
        projectId,
        relPath,
        ...(mode === 'split' && typeof draft === 'string' ? { draftHtml: draft } : {}),
        themeCss: initialCss,
        ...(allowExternal ? { allowExternalAssets: true } : {}),
      })
        .then((res) => {
          if (cancelled) {
            if (res?.id) void invoke('artifactSandbox.releaseView', { id: res.id }).catch(() => {});
            return;
          }
          if (!res || typeof res.url !== 'string' || !res.url) {
            setUseLegacyFallback(true);
            return;
          }
          const prevId = ownedViewId;
          ownedViewId = res.id;
          setSandboxMeta(res);
          setSandboxError(undefined);
          if (prevId && prevId !== res.id) {
            void invoke('artifactSandbox.releaseView', { id: prevId }).catch(() => {});
          }
        })
        .catch((err) => {
          if (cancelled) return;
          const code = extractFailureCode(err);
          if (code === 'ACTION_UNAVAILABLE' || code === 'ACTION_UNSUPPORTED' || code === 'REMOTE_ACTION_NOT_ALLOWED') {
            setUseLegacyFallback(true);
            return;
          }
          releaseOwnedView();
          setSandboxMeta(undefined);
          setSandboxError(code);
        });
      return () => {
        cancelled = true;
      };
    },
  );

  // Legacy fallback query (only active when direct registration is unavailable in older harnesses).
  const renderQuery = createHostQuery<ProjectHtmlRenderPayload>(
    'projects.files.renderHtml',
    () => {
      if (!useLegacyFallback()) return undefined;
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
    const directErr = sandboxError();
    if (directErr && /FILE_TOO_LARGE|ARTIFACT_TOO_LARGE/i.test(directErr)) return true;
    const err = renderQuery.error() as { code?: string; message?: string } | undefined;
    if (!err) return false;
    return err.code === 'FILE_TOO_LARGE' || /FILE_TOO_LARGE/.test(err.message ?? '');
  });

  const activeSandboxMeta = createMemo(() => {
    const meta = sandboxMeta();
    if (!meta || meta.relPath !== params.selection().relPath) return undefined;
    return meta;
  });

  const sandboxUrl = createMemo(() => activeSandboxMeta()?.url);

  const registerError = createMemo(() => {
    if (!isHtmlFile() || isOversizedError()) return undefined;
    return sandboxError();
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
    const meta = activeSandboxMeta();
    if (meta) {
      return {
        count: meta.blockedExternalCount ?? 0,
        origins: meta.blockedExternalOrigins ?? [],
      };
    }
    const bundled = renderQuery.data();
    if (bundled && bundled.relPath === params.selection().relPath) {
      return {
        count: bundled.blockedExternalCount ?? 0,
        origins: bundled.blockedExternalOrigins ?? [],
      };
    }
    return detectExternalHtmlResources(renderedHtml() ?? '');
  });

  const skippedAssets = createMemo<readonly SkippedHtmlAssetInfo[]>(() => {
    if (!isHtmlFile()) return [];
    const meta = activeSandboxMeta();
    if (meta) return meta.skippedAssets ?? [];
    const bundled = renderQuery.data();
    if (bundled && bundled.relPath === params.selection().relPath) {
      return bundled.skippedAssets ?? [];
    }
    return [];
  });

  const inlinedRelPaths = createMemo(() => {
    const meta = activeSandboxMeta();
    if (meta) return meta.inlinedRelPaths ?? [];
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
    releaseOwnedView();
    setSandboxMeta(undefined);
    setSandboxError(undefined);
    setAllowExternalAssets(false);
    setSplitHtmlDraft('');
  }

  function refresh() {
    if (!isHtmlFile()) return;
    setReloadSeq((v) => v + 1);
    if (useLegacyFallback()) renderQuery.refresh();
  }

  function reload() {
    setSandboxError(undefined);
    setReloadSeq((v) => v + 1);
    if (useLegacyFallback()) renderQuery.refresh();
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
    sandboxUrl,
    registerError,
    skippedAssets,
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
    stageState: (relPath: string, onSwitchToSource: () => void) => ({
      oversized: isOversizedError(),
      sandboxUrl: sandboxUrl(),
      registerError: registerError(),
      preRegisteredManaged: !useLegacyFallback(),
      skippedAssets: skippedAssets(),
      renderedHtml: renderedHtml(),
      blockedExternalCount: externalInfo().count,
      blockedExternalOrigins: externalInfo().origins,
      allowExternalAssets: allowExternalAssets(),
      reloadSeq: reloadSeq(),
      expandSeq: expandSeq(),
      onToggleAllowExternalAssets: (next: boolean) => setAllowExternalAssets(next),
      onOpenExternal: !params.isRemote() ? () => openExternal(relPath) : undefined,
      onSwitchToSource,
      onRetry: reload,
    }),
  };
}
