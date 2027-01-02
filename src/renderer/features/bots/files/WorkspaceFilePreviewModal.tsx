import { detectExternalHtmlResources, type SkippedHtmlAssetInfo } from '@tidehand/remote-protocol';
import { createEffect, createMemo, createSignal, For, Match, onCleanup, Show, Switch, untrack } from 'solid-js';
import type {
  LibraryPreviewDocxData,
  LibraryPreviewEpubData,
  LibraryPreviewPptxData,
  LibraryPreviewSheetData,
} from '../../../../shared/library';
import { createHostAction, HostFailure, invoke } from '../../../app/host';
import { useRemoteContext } from '../../../app/remote-context';
import { usePreferences } from '../../../i18n/preferences';
import { HtmlArtifactFrame } from '../../../shared/execution/HtmlArtifactFrame';
import { MarkdownContent } from '../../../shared/execution/MarkdownContent';
import { useResolvedTheme } from '../../../theme/context';
import { buildHtmlArtifactThemeCss } from '../../../theme/rich-bridge';
import { Action, Modal } from '../../../ui/components';
import { Icon } from '../../../ui/icons';
import { ErrorNotice, Loading } from '../../../ui/live';
import { toast } from '../../../ui/toast';
import { formatFileBytes, formatFullFileTimestamp, utf8ToBase64, type WorkspaceTreeEntry } from './file-format';
import {
  WorkspaceAudioPreviewView,
  WorkspaceCodePreviewView,
  WorkspaceEpubPreviewView,
} from './WorkspacePreviewMediaViews';
import '../styles/workspace-file-preview.css';

type PreviewKind =
  | 'image'
  | 'video'
  | 'audio'
  | 'pdf'
  | 'epub'
  | 'markdown'
  | 'text'
  | 'html'
  | 'sheet'
  | 'docx'
  | 'pptx'
  | 'unsupported';

export interface WorkspaceFilePreviewData {
  path: string;
  relativePath?: string;
  displayPath: string;
  name: string;
  mimeType?: string;
  bytes: number;
  mtimeMs?: number;
  writable: boolean;
  editable: boolean;
  isExternal?: boolean;
  fileToken?: string;
  previewKind: PreviewKind;
  dataUrl?: string;
  text?: string;
  language?: string;
  truncated?: boolean;
  sheet?: LibraryPreviewSheetData;
  docx?: LibraryPreviewDocxData;
  pptx?: LibraryPreviewPptxData;
  epub?: LibraryPreviewEpubData;
  renderedHtml?: string;
  skippedAssets?: SkippedHtmlAssetInfo[];
  blockedExternalCount?: number;
  blockedExternalOrigins?: string[];
  reason?: string;
}

const isMacDesktop = () => typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform || navigator.userAgent);

/**
 * Unified workspace file preview & lightweight editor modal.
 * Supports images/SVG, local & remote PDF/audio/video streaming (`tidehand-preview://`),
 * Markdown (rendered/edit), zero-egress HTML sandbox, Office documents (XLSX/CSV/TSV/DOCX/PPTX),
 * EPUB chapters, line-numbered code preview with `:line` jump highlighting, macOS Quick Look,
 * and UTF-8 lightweight editing with Cmd/Ctrl+S save.
 */
export function WorkspaceFilePreviewModal(props: {
  botId: string;
  sessionId?: string;
  entry: WorkspaceTreeEntry;
  fileToken?: string;
  isExternal?: boolean;
  isOutsideProject?: boolean;
  initialLineStart?: number;
  initialLineEnd?: number;
  archived?: boolean;
  canMention: boolean;
  onInsertMention?: (entry: WorkspaceTreeEntry) => void;
  onLocateInSidebar?: (entry: WorkspaceTreeEntry) => void;
  onReveal?: (entry: WorkspaceTreeEntry) => void;
  onOpenExternal?: (entry: WorkspaceTreeEntry) => void;
  onCopyPath?: (entry: WorkspaceTreeEntry, mode: 'relative' | 'absolute') => void;
  onSaved?: () => void;
  onClose: () => void;
}) {
  const { t, language, formatError } = usePreferences();
  const { resolved: appearanceResolved } = useResolvedTheme();
  const remote = useRemoteContext();
  const [data, setData] = createSignal<WorkspaceFilePreviewData>();
  const [loading, setLoading] = createSignal(true);
  const [loadError, setLoadError] = createSignal<unknown>();
  const [selectedSheet, setSelectedSheet] = createSignal<string | undefined>();
  const [selectedChapter, setSelectedChapter] = createSignal<number | undefined>();
  const [viewMode, setViewMode] = createSignal<'preview' | 'edit'>('preview');
  const [draft, setDraft] = createSignal('');
  const [savedFlag, setSavedFlag] = createSignal(false);
  const [imageUrl, setImageUrl] = createSignal<string>();
  const [imageError, setImageError] = createSignal(false);
  const [pdfUrl, setPdfUrl] = createSignal<string>();
  const [pdfError, setPdfError] = createSignal(false);
  const [videoUrl, setVideoUrl] = createSignal<string>();
  const [videoError, setVideoError] = createSignal(false);
  const [audioUrl, setAudioUrl] = createSignal<string>();
  const [audioError, setAudioError] = createSignal(false);
  const [allowExternalAssets, setAllowExternalAssets] = createSignal(false);
  const [htmlSandboxUrl, setHtmlSandboxUrl] = createSignal<string>();
  const [htmlSandboxError, setHtmlSandboxError] = createSignal<string>();
  const [htmlSkippedAssets, setHtmlSkippedAssets] = createSignal<readonly SkippedHtmlAssetInfo[]>([]);
  const [htmlExternalOverride, setHtmlExternalOverride] = createSignal<{ count: number; origins: string[] }>();
  const [htmlRetrySeq, setHtmlRetrySeq] = createSignal(0);
  const [htmlDirectUnsupported, setHtmlDirectUnsupported] = createSignal(false);
  const saveAction = createHostAction();
  let ownedHtmlViewId: string | undefined;

  function releaseOwnedHtmlView() {
    if (!ownedHtmlViewId) return;
    const id = ownedHtmlViewId;
    ownedHtmlViewId = undefined;
    void invoke('artifactSandbox.releaseView', { id }).catch(() => {});
  }

  onCleanup(() => {
    releaseOwnedHtmlView();
  });

  let fetchEpoch = 0;

  async function loadPreview(sheet?: string, chapter?: number) {
    const epoch = ++fetchEpoch;
    setLoading(true);
    setLoadError(undefined);
    setImageError(false);
    setPdfError(false);
    setVideoError(false);
    setAudioError(false);
    setAllowExternalAssets(false);
    const loadForPath = async (targetPath: string, relPath: string, token?: string) => {
      const res = await invoke<WorkspaceFilePreviewData>('workspace.previewFile', {
        botId: props.botId,
        ...(props.sessionId ? { sessionId: props.sessionId } : {}),
        ...(token ? { fileToken: token } : { path: targetPath, relativePath: relPath }),
        ...(sheet ? { sheet } : {}),
        ...(chapter ? { chapter } : {}),
      });
      if (epoch !== fetchEpoch) return;
      setData(res);
      setDraft(res.text ?? '');
      setSavedFlag(false);
      // Open all formats (including code/text) in clean read-only preview mode first;
      // users explicitly switch to Edit mode when modifying writable workspace files.
      setViewMode('preview');
    };

    try {
      await loadForPath(props.entry.path || props.entry.displayPath, props.entry.displayPath, props.fileToken);
    } catch (err) {
      if (epoch !== fetchEpoch) return;
      const query = props.entry.displayPath || props.entry.path;
      if (query && !props.fileToken) {
        try {
          const resolved = await invoke<{
            found: boolean;
            path?: string;
            relativePath?: string;
            displayPath?: string;
            fileToken?: string;
          }>('workspace.resolveFile', {
            botId: props.botId,
            ...(props.sessionId ? { sessionId: props.sessionId } : {}),
            query,
          });
          if (epoch !== fetchEpoch) return;
          if (
            resolved.found &&
            (resolved.fileToken || resolved.path || resolved.displayPath || resolved.relativePath)
          ) {
            await loadForPath(
              resolved.path ?? resolved.displayPath ?? resolved.relativePath ?? query,
              resolved.displayPath ?? resolved.relativePath ?? query,
              resolved.fileToken,
            );
            return;
          }
        } catch {
          // Fall through to original load error.
        }
      }
      setLoadError(err);
    } finally {
      if (epoch === fetchEpoch) setLoading(false);
    }
  }

  createEffect(
    () => ({
      path: props.entry.displayPath,
      token: props.fileToken,
      sheet: selectedSheet(),
      chapter: selectedChapter(),
    }),
    ({ sheet, chapter }) => {
      void loadPreview(sheet, chapter);
    },
  );

  // Register large remote images (`TRANSFER_REQUIRED`) via `tidehand-preview://`.
  createEffect(
    () => ({
      kind: data()?.previewKind,
      dataUrl: data()?.dataUrl,
      reason: data()?.reason,
      path: data()?.displayPath ?? data()?.relativePath ?? data()?.path,
      fileToken: data()?.fileToken ?? props.fileToken,
    }),
    ({ kind, dataUrl, reason, path, fileToken }) => {
      if (kind !== 'image') {
        setImageUrl(undefined);
        return;
      }
      if (dataUrl) {
        setImageUrl(dataUrl);
        setImageError(false);
        return;
      }
      if (reason !== 'TRANSFER_REQUIRED' || (!path && !fileToken)) {
        setImageUrl(undefined);
        return;
      }
      let cancelled = false;
      setImageError(false);
      void invoke<{ url: string }>('previewProtocol.registerWorkspaceFile', {
        botId: props.botId,
        ...(props.sessionId ? { sessionId: props.sessionId } : {}),
        ...(fileToken ? { fileToken } : { relativePath: path, path }),
      })
        .then((res) => {
          if (!cancelled) setImageUrl(res.url);
        })
        .catch(() => {
          if (!cancelled) {
            setImageUrl(undefined);
            setImageError(true);
          }
        });
      return () => {
        cancelled = true;
      };
    },
  );

  // Register local & remote PDFs via `tidehand-preview://` for smooth streaming up to 30 MiB.
  createEffect(
    () => ({
      kind: data()?.previewKind,
      path: data()?.displayPath ?? data()?.relativePath ?? data()?.path,
      fileToken: data()?.fileToken ?? props.fileToken,
      dataUrl: data()?.dataUrl,
      name: data()?.name,
    }),
    ({ kind, path, fileToken, dataUrl, name }) => {
      if (kind !== 'pdf') {
        setPdfUrl(undefined);
        setPdfError(false);
        return;
      }
      let cancelled = false;
      setPdfError(false);
      const register = async () => {
        if (dataUrl) {
          return invoke<{ url: string }>('previewProtocol.registerDataUrl', {
            dataUrl,
            name: name || 'document.pdf',
          });
        }
        if (fileToken || path) {
          return invoke<{ url: string }>('previewProtocol.registerWorkspaceFile', {
            botId: props.botId,
            ...(props.sessionId ? { sessionId: props.sessionId } : {}),
            ...(fileToken ? { fileToken } : { relativePath: path, path }),
          });
        }
        throw new Error('PDF_UNAVAILABLE');
      };
      void register()
        .then((res) => {
          if (!cancelled) setPdfUrl(res.url);
        })
        .catch(() => {
          if (!cancelled) {
            setPdfUrl(undefined);
            setPdfError(true);
          }
        });
      return () => {
        cancelled = true;
      };
    },
  );

  // Register local & remote videos via `tidehand-preview://` for smooth HTTP Range streaming.
  createEffect(
    () => ({
      kind: data()?.previewKind,
      path: data()?.displayPath ?? data()?.relativePath ?? data()?.path,
      fileToken: data()?.fileToken ?? props.fileToken,
    }),
    ({ kind, path, fileToken }) => {
      if (kind !== 'video' || (!path && !fileToken)) {
        setVideoUrl(undefined);
        setVideoError(false);
        return;
      }
      let cancelled = false;
      setVideoError(false);
      void invoke<{ url: string }>('previewProtocol.registerWorkspaceFile', {
        botId: props.botId,
        ...(props.sessionId ? { sessionId: props.sessionId } : {}),
        ...(fileToken ? { fileToken } : { relativePath: path, path }),
      })
        .then((res) => {
          if (!cancelled) setVideoUrl(res.url);
        })
        .catch(() => {
          if (!cancelled) {
            setVideoUrl(undefined);
            setVideoError(true);
          }
        });
      return () => {
        cancelled = true;
      };
    },
  );

  // Register local & remote audio via `tidehand-preview://` for smooth Range playback.
  createEffect(
    () => ({
      kind: data()?.previewKind,
      path: data()?.displayPath ?? data()?.relativePath ?? data()?.path,
      fileToken: data()?.fileToken ?? props.fileToken,
    }),
    ({ kind, path, fileToken }) => {
      if (kind !== 'audio' || (!path && !fileToken)) {
        setAudioUrl(undefined);
        setAudioError(false);
        return;
      }
      let cancelled = false;
      setAudioError(false);
      void invoke<{ url: string }>('previewProtocol.registerWorkspaceFile', {
        botId: props.botId,
        ...(props.sessionId ? { sessionId: props.sessionId } : {}),
        ...(fileToken ? { fileToken } : { relativePath: path, path }),
      })
        .then((res) => {
          if (!cancelled) setAudioUrl(res.url);
        })
        .catch(() => {
          if (!cancelled) {
            setAudioUrl(undefined);
            setAudioError(true);
          }
        });
      return () => {
        cancelled = true;
      };
    },
  );

  const canEdit = () => Boolean(data()?.editable && !props.archived && !remote.isRemote() && !props.isExternal);
  const isDirty = () => canEdit() && draft() !== (data()?.text ?? '');
  const hasDualMode = () => {
    const d = data();
    if (!d) return false;
    return (
      d.previewKind === 'markdown' ||
      d.previewKind === 'html' ||
      (d.previewKind === 'text' && canEdit()) ||
      (d.previewKind === 'image' && typeof d.text === 'string')
    );
  };
  const canQuickLook = () => !remote.isRemote() && isMacDesktop() && Boolean(data());

  function triggerQuickLook() {
    const f = data();
    if (!f) return;
    void invoke('workspace.quickLook', {
      botId: props.botId,
      ...(props.sessionId ? { sessionId: props.sessionId } : {}),
      ...(f.fileToken || props.fileToken
        ? { fileToken: f.fileToken ?? props.fileToken }
        : { path: f.path, relativePath: f.displayPath ?? f.relativePath ?? props.entry.displayPath }),
    }).catch(() => {});
  }

  const htmlPreviewContent = createMemo(() => {
    const f = data();
    if (!f || f.previewKind !== 'html') return '';
    return !isDirty() && f.renderedHtml ? f.renderedHtml : draft();
  });

  // Register workspace HTML directly over `tidehand-artifact://` (local zero-Base64 streaming / remote E2EE lazy).
  createEffect(
    () => ({
      kind: data()?.previewKind,
      mode: viewMode(),
      path: data()?.displayPath ?? data()?.relativePath ?? data()?.path,
      fileToken: data()?.fileToken ?? props.fileToken,
      mtimeMs: data()?.mtimeMs,
      dirty: isDirty(),
      draftText: isDirty() ? draft() : undefined,
      allowExternal: allowExternalAssets(),
      retry: htmlRetrySeq(),
      unsupported: htmlDirectUnsupported(),
    }),
    ({ kind, mode, path, fileToken, dirty, draftText, allowExternal, unsupported }) => {
      if (unsupported || kind !== 'html' || mode !== 'preview' || (!path && !fileToken)) {
        releaseOwnedHtmlView();
        setHtmlSandboxUrl(undefined);
        setHtmlSandboxError(undefined);
        setHtmlSkippedAssets([]);
        setHtmlExternalOverride(undefined);
        return;
      }
      let cancelled = false;
      setHtmlSandboxError(undefined);
      setHtmlSkippedAssets([]);
      const themeCss = buildHtmlArtifactThemeCss(untrack(appearanceResolved));
      void invoke<{
        id: string;
        url: string;
        skippedAssets?: SkippedHtmlAssetInfo[];
        blockedExternalCount?: number;
        blockedExternalOrigins?: string[];
      }>('artifactSandbox.registerWorkspaceFile', {
        botId: props.botId,
        ...(props.sessionId ? { sessionId: props.sessionId } : {}),
        ...(fileToken ? { fileToken } : { relativePath: path, path }),
        ...(dirty && typeof draftText === 'string' ? { draftHtml: draftText } : {}),
        themeCss,
        ...(allowExternal ? { allowExternalAssets: true } : {}),
      })
        .then((res) => {
          if (cancelled) {
            if (res?.id) void invoke('artifactSandbox.releaseView', { id: res.id }).catch(() => {});
            return;
          }
          if (!res || typeof res.url !== 'string' || !res.url) {
            setHtmlDirectUnsupported(true);
            return;
          }
          const prevId = ownedHtmlViewId;
          ownedHtmlViewId = res.id;
          setHtmlSandboxUrl(res.url);
          setHtmlSandboxError(undefined);
          setHtmlSkippedAssets(res.skippedAssets ?? []);
          setHtmlExternalOverride({
            count: res.blockedExternalCount ?? 0,
            origins: res.blockedExternalOrigins ?? [],
          });
          if (prevId && prevId !== res.id) {
            void invoke('artifactSandbox.releaseView', { id: prevId }).catch(() => {});
          }
        })
        .catch((err) => {
          if (cancelled) return;
          const code =
            err instanceof HostFailure
              ? err.code
              : err instanceof Error && err.message
                ? err.message
                : 'ARTIFACT_UNAVAILABLE';
          if (code === 'ACTION_UNAVAILABLE' || code === 'ACTION_UNSUPPORTED' || code === 'REMOTE_ACTION_NOT_ALLOWED') {
            setHtmlDirectUnsupported(true);
            return;
          }
          releaseOwnedHtmlView();
          setHtmlSandboxUrl(undefined);
          setHtmlSandboxError(code);
        });
      return () => {
        cancelled = true;
      };
    },
  );

  const htmlExternalInfo = createMemo(() => {
    const f = data();
    if (!f || f.previewKind !== 'html') return { count: 0, origins: [] as string[] };
    const override = htmlExternalOverride();
    if (override) return override;
    if (isDirty()) return detectExternalHtmlResources(draft());
    return {
      count: f.blockedExternalCount ?? 0,
      origins: f.blockedExternalOrigins ?? [],
    };
  });

  const effectiveHtmlSkippedAssets = createMemo<readonly SkippedHtmlAssetInfo[]>(() => {
    if (!htmlDirectUnsupported()) {
      return htmlSkippedAssets();
    }
    return data()?.skippedAssets ?? [];
  });

  function saveOpenedFile() {
    const file = data();
    if (!file || !canEdit() || !isDirty()) return;
    const savedPath = file.path;
    const savedEpoch = fetchEpoch;
    setSavedFlag(false);
    void saveAction.execute(
      () =>
        invoke('workspace.writeFile', {
          botId: props.botId,
          ...(props.sessionId ? { sessionId: props.sessionId } : {}),
          path: file.path || file.displayPath || props.entry.displayPath,
          content: draft(),
        }),
      () => {
        const nextText = draft();
        const nextBytes = new TextEncoder().encode(nextText).byteLength;
        const isSvg = file.previewKind === 'image' && /\.svg$/i.test(file.name);
        const nextExternal = file.previewKind === 'html' ? detectExternalHtmlResources(nextText) : undefined;
        setData({
          ...file,
          text: nextText,
          renderedHtml: file.previewKind === 'html' ? undefined : file.renderedHtml,
          blockedExternalCount: nextExternal?.count,
          blockedExternalOrigins: nextExternal?.origins,
          bytes: nextBytes,
          mtimeMs: Date.now(),
          ...(isSvg ? { dataUrl: `data:image/svg+xml;base64,${utf8ToBase64(nextText)}` } : {}),
        });
        setSavedFlag(true);
        toast.success(t('desktop.bots.saved'));
        props.onSaved?.();
        if (file.previewKind === 'html' && !remote.isRemote()) {
          void invoke<WorkspaceFilePreviewData>('workspace.previewFile', {
            botId: props.botId,
            ...(props.sessionId ? { sessionId: props.sessionId } : {}),
            path: savedPath,
            relativePath: file.displayPath ?? props.entry.displayPath,
          })
            .then((refreshed) => {
              if (savedEpoch !== fetchEpoch) return;
              setData((cur) =>
                cur && cur.path === savedPath && draft() === nextText
                  ? {
                      ...cur,
                      renderedHtml: refreshed.renderedHtml,
                      blockedExternalCount: refreshed.blockedExternalCount,
                      blockedExternalOrigins: refreshed.blockedExternalOrigins,
                    }
                  : cur,
              );
            })
            .catch(() => {
              // Keep raw draft preview fallback if background re-bundle fails transiently.
            });
        }
      },
    );
  }

  // Support Cmd+S / Ctrl+S inside the modal when editing.
  if (typeof window !== 'undefined') {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
      if (event.key.toLowerCase() !== 's') return;
      if (!canEdit() || viewMode() !== 'edit') return;
      event.preventDefault();
      saveOpenedFile();
    };
    window.addEventListener('keydown', onKeyDown);
    onCleanup(() => window.removeEventListener('keydown', onKeyDown));
  }

  const modalTitle = () => (props.isExternal || data()?.isExternal ? props.entry.name : props.entry.displayPath);

  return (
    <Modal title={modalTitle()} class="workspace-preview-modal" onClose={props.onClose}>
      <div class="workspace-preview-bar">
        <div class="workspace-preview-meta">
          <span class="workspace-preview-dot-item">
            <span class={['workspace-preview-status-dot', canEdit() ? 'is-editable' : '']} />
            <span>{canEdit() ? t('desktop.bots.editable') : t('common.state.readOnly')}</span>
          </span>
          <Show when={props.isOutsideProject || props.isExternal || data()?.isExternal}>
            <span class="muted" aria-hidden="true">
              ·
            </span>
            <span class="muted">
              {props.isOutsideProject
                ? t('desktop.bots.filesOutsideProjectTag')
                : t('desktop.bots.filesOutsideWorkspaceTag')}
            </span>
          </Show>
          <Show when={data()}>
            {(file) => (
              <>
                <span class="muted" aria-hidden="true">
                  ·
                </span>
                <span class="muted tabular-nums">{formatFileBytes(file().bytes)}</span>
                <Show when={file().mtimeMs}>
                  <span class="muted" aria-hidden="true">
                    ·
                  </span>
                  <span class="muted tabular-nums">{formatFullFileTimestamp(file().mtimeMs, language())}</span>
                </Show>
              </>
            )}
          </Show>
          <Show when={savedFlag()}>
            <span class="muted" aria-hidden="true">
              ·
            </span>
            <span class="workspace-preview-saved">{t('desktop.bots.saved')}</span>
          </Show>
        </div>

        <div class="workspace-preview-tools">
          <Show when={hasDualMode()}>
            <div class="workspace-preview-segment" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={viewMode() === 'preview' ? 'true' : 'false'}
                class={['workspace-preview-seg-btn', { 'is-active': viewMode() === 'preview' }]}
                onClick={() => setViewMode('preview')}
              >
                {t('desktop.bots.filesPreviewMode')}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={viewMode() === 'edit' ? 'true' : 'false'}
                class={['workspace-preview-seg-btn', { 'is-active': viewMode() === 'edit' }]}
                onClick={() => setViewMode('edit')}
              >
                {canEdit() ? t('desktop.base.edit') : t('desktop.bots.filesSourceMode')}
              </button>
            </div>
          </Show>

          <Show when={props.canMention && props.onInsertMention}>
            <button
              type="button"
              class="icon-button workspace-preview-tool-btn"
              title={t('desktop.bots.filesInsertMention')}
              aria-label={t('desktop.bots.filesInsertMention')}
              onClick={() => {
                props.onInsertMention?.(props.entry);
                props.onClose();
              }}
            >
              <span class="workspace-file-at-glyph" aria-hidden="true">
                @
              </span>
            </button>
          </Show>
          <Show when={!props.isExternal && !data()?.isExternal && props.onLocateInSidebar}>
            <button
              type="button"
              class="icon-button workspace-preview-tool-btn"
              title={t('desktop.bots.filesLocateInSidebar')}
              aria-label={t('desktop.bots.filesLocateInSidebar')}
              onClick={() => {
                props.onLocateInSidebar?.(props.entry);
                props.onClose();
              }}
            >
              <Icon name="sidebarRight" size="sm" />
            </button>
          </Show>
          <Show when={canQuickLook()}>
            <button
              type="button"
              class="icon-button workspace-preview-tool-btn"
              title={t('desktop.bots.filesQuickLook')}
              aria-label={t('desktop.bots.filesQuickLook')}
              onClick={triggerQuickLook}
            >
              <Icon name="eye" size="sm" />
            </button>
          </Show>
          <Show when={props.onCopyPath}>
            <button
              type="button"
              class="icon-button workspace-preview-tool-btn"
              title={t('desktop.bots.filesCopyRelativePath')}
              aria-label={t('desktop.bots.filesCopyRelativePath')}
              onClick={() => props.onCopyPath?.(props.entry, 'relative')}
            >
              <Icon name="copy" size="sm" />
            </button>
          </Show>
          <Show when={!remote.isRemote() && props.onReveal}>
            <button
              type="button"
              class="icon-button workspace-preview-tool-btn"
              title={t('desktop.execution.showInFinder')}
              aria-label={t('desktop.execution.showInFinder')}
              onClick={() => props.onReveal?.(props.entry)}
            >
              <Icon name="folder" size="sm" />
            </button>
          </Show>
          <Show when={!remote.isRemote() && props.onOpenExternal}>
            <button
              type="button"
              class="icon-button workspace-preview-tool-btn"
              title={t('desktop.bots.filesOpenExternal')}
              aria-label={t('desktop.bots.filesOpenExternal')}
              onClick={() => props.onOpenExternal?.(props.entry)}
            >
              <Icon name="arrowUpRight" size="sm" />
            </button>
          </Show>
        </div>
      </div>

      <Loading active={loading()} />
      <ErrorNotice
        error={loadError() ?? saveAction.error()}
        showCode={false}
        onRetry={() => void loadPreview(selectedSheet(), selectedChapter())}
      />

      <Show when={!loading() && data()}>
        {(file) => (
          <div class="workspace-preview-stage">
            <Show
              when={viewMode() === 'edit' && typeof file().text === 'string'}
              fallback={
                <Switch
                  fallback={
                    <div class="workspace-preview-fallback">
                      <Icon name="fileGeneric" size="lg" />
                      <strong>{file().name}</strong>
                      <p class="muted">
                        {file().reason === 'FILE_TOO_LARGE_FOR_PREVIEW'
                          ? t('desktop.bots.filesPreviewTooLarge')
                          : t('desktop.bots.filesPreviewUnsupported')}
                      </p>
                      <Show when={!remote.isRemote()}>
                        <div class="workspace-preview-fallback-actions">
                          <Show when={canQuickLook()}>
                            <Action onClick={triggerQuickLook}>{t('desktop.bots.filesQuickLook')}</Action>
                          </Show>
                          <Show when={props.onReveal}>
                            <Action onClick={() => props.onReveal?.(props.entry)}>
                              {t('desktop.execution.showInFinder')}
                            </Action>
                          </Show>
                          <Show when={props.onOpenExternal}>
                            <Action primary onClick={() => props.onOpenExternal?.(props.entry)}>
                              {t('desktop.bots.filesOpenExternal')}
                            </Action>
                          </Show>
                        </div>
                      </Show>
                    </div>
                  }
                >
                  <Match when={file().previewKind === 'image'}>
                    <Show
                      when={imageUrl() && !imageError()}
                      fallback={
                        <Show when={imageError()} fallback={<Loading active />}>
                          <div class="workspace-preview-fallback">
                            <Icon name="alertCircle" size="md" />
                            <p class="muted">{t('common.media.imageDecodeFailed')}</p>
                          </div>
                        </Show>
                      }
                    >
                      <div class="workspace-preview-image-wrap">
                        <img
                          src={imageUrl()}
                          alt={file().name}
                          class="workspace-preview-image"
                          onError={() => setImageError(true)}
                        />
                      </div>
                    </Show>
                  </Match>

                  <Match when={file().previewKind === 'audio'}>
                    <WorkspaceAudioPreviewView
                      name={file().name}
                      audioUrl={audioUrl()}
                      audioError={audioError()}
                      onError={() => setAudioError(true)}
                    />
                  </Match>

                  <Match when={file().previewKind === 'epub' && file().epub}>
                    <WorkspaceEpubPreviewView epub={file().epub!} onSelectChapter={(ch) => setSelectedChapter(ch)} />
                  </Match>

                  <Match when={file().previewKind === 'text' && typeof file().text === 'string'}>
                    <WorkspaceCodePreviewView
                      text={draft()}
                      language={file().language}
                      truncated={file().truncated}
                      lineStart={props.initialLineStart}
                      lineEnd={props.initialLineEnd}
                    />
                  </Match>

                  <Match when={file().previewKind === 'video'}>
                    <Show
                      when={videoUrl() && !videoError()}
                      fallback={
                        <Show when={videoError()} fallback={<Loading active />}>
                          <div class="attachment-image-error-card" role="alert">
                            <Icon name="alertCircle" size="md" />
                            <div class="attachment-image-error-copy">
                              <strong>{file().name}</strong>
                              <span class="muted">{t('common.media.videoDecodeFailed')}</span>
                            </div>
                          </div>
                        </Show>
                      }
                    >
                      <div class="attachment-video-stage">
                        <video
                          class="attachment-video-player"
                          src={videoUrl()}
                          controls
                          preload="metadata"
                          playsinline
                          onError={() => setVideoError(true)}
                        />
                      </div>
                    </Show>
                  </Match>

                  <Match when={file().previewKind === 'pdf'}>
                    <Show
                      when={pdfUrl() && !pdfError()}
                      fallback={
                        <div class="workspace-preview-fallback">
                          <Icon name="filePdf" size="lg" />
                          <p class="muted">
                            {pdfError() ? formatError(new Error('PDF_UNAVAILABLE')).message : t('common.state.loading')}
                          </p>
                        </div>
                      }
                    >
                      <iframe src={pdfUrl()} title={file().name} class="workspace-preview-pdf" />
                    </Show>
                  </Match>

                  <Match when={file().previewKind === 'markdown' && typeof file().text === 'string'}>
                    <div class="workspace-preview-markdown">
                      <MarkdownContent text={draft()} workspaceOwner={{ kind: 'bot', id: props.botId }} />
                    </div>
                  </Match>

                  <Match when={file().previewKind === 'html' && typeof file().text === 'string'}>
                    <div class="workspace-preview-html">
                      <HtmlArtifactFrame
                        variant="stage"
                        html={htmlPreviewContent()}
                        title={file().name}
                        preRegisteredUrl={htmlSandboxUrl()}
                        preRegisteredError={htmlSandboxError()}
                        preRegisteredManaged={!htmlDirectUnsupported()}
                        skippedAssets={effectiveHtmlSkippedAssets()}
                        allowExternalAssets={allowExternalAssets()}
                        blockedExternalCount={htmlExternalInfo().count}
                        blockedExternalOrigins={htmlExternalInfo().origins}
                        onToggleAllowExternalAssets={(next) => setAllowExternalAssets(next)}
                        onOpenExternal={
                          !remote.isRemote() && props.onOpenExternal
                            ? () => props.onOpenExternal?.(props.entry)
                            : undefined
                        }
                        onSwitchToSource={canEdit() ? () => setViewMode('edit') : undefined}
                        onRetry={() => setHtmlRetrySeq((n) => n + 1)}
                      />
                    </div>
                  </Match>

                  <Match when={file().previewKind === 'sheet' && file().sheet}>
                    {(sheetData) => {
                      const sheet = () => sheetData();
                      return (
                        <div class="workspace-preview-sheet">
                          <Show when={(sheet().sheets?.length ?? 0) > 1}>
                            <div class="workspace-preview-sheet-tabs">
                              <For each={sheet().sheets}>
                                {(sheetName) => (
                                  <button
                                    type="button"
                                    class={[
                                      'workspace-preview-seg-btn',
                                      { 'is-active': (selectedSheet() ?? sheet().activeSheet) === sheetName },
                                    ]}
                                    onClick={() => setSelectedSheet(sheetName)}
                                  >
                                    {sheetName}
                                  </button>
                                )}
                              </For>
                            </div>
                          </Show>
                          <div class="workspace-preview-table-scroll">
                            <table class="workspace-preview-table">
                              <tbody>
                                <For each={sheet().rows}>
                                  {(row, rowIndex) => (
                                    <tr>
                                      <For each={row}>
                                        {(cell) => (rowIndex() === 0 ? <th>{cell}</th> : <td>{cell}</td>)}
                                      </For>
                                    </tr>
                                  )}
                                </For>
                              </tbody>
                            </table>
                          </div>
                        </div>
                      );
                    }}
                  </Match>

                  <Match when={file().previewKind === 'docx' && file().docx}>
                    <div class="workspace-preview-doc">
                      <For each={file().docx!.paragraphs}>{(para) => <p>{para}</p>}</For>
                    </div>
                  </Match>

                  <Match when={file().previewKind === 'pptx' && file().pptx}>
                    <div class="workspace-preview-slides">
                      <For each={file().pptx!.slides}>
                        {(slide, idx) => (
                          <div class="workspace-preview-slide">
                            <h4>
                              {idx() + 1}. {slide.title}
                            </h4>
                            <For each={slide.lines}>{(line) => <p>{line}</p>}</For>
                          </div>
                        )}
                      </For>
                    </div>
                  </Match>
                </Switch>
              }
            >
              <Show when={file().truncated}>
                <p class="muted workspace-preview-truncated-note">{t('desktop.bots.filesPreviewTruncated')}</p>
              </Show>
              <textarea
                class="workspace-light-editor"
                rows={20}
                spellcheck={false}
                readonly={!canEdit()}
                value={draft()}
                onInput={(event) => {
                  setDraft(event.currentTarget.value);
                  setSavedFlag(false);
                }}
              />
            </Show>
          </div>
        )}
      </Show>

      <div class="dialog-footer-actions">
        <Action onClick={props.onClose}>{t('desktop.base.close')}</Action>
        <Show when={canEdit() && viewMode() === 'edit'}>
          <Action primary disabled={saveAction.pending() || !isDirty()} onClick={saveOpenedFile}>
            {saveAction.pending() ? t('desktop.bots.saving') : t('desktop.base.save')}
          </Action>
        </Show>
      </div>
    </Modal>
  );
}
