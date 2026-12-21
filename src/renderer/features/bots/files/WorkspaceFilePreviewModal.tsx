import { detectExternalHtmlResources } from '@tidehand/remote-protocol';
import { createEffect, createMemo, createSignal, For, Match, onCleanup, Show, Switch } from 'solid-js';
import type {
  LibraryPreviewDocxData,
  LibraryPreviewPptxData,
  LibraryPreviewSheetData,
} from '../../../../shared/library';
import { createHostAction, invoke } from '../../../app/host';
import { useRemoteContext } from '../../../app/remote-context';
import { usePreferences } from '../../../i18n/preferences';
import { HtmlArtifactFrame } from '../../../shared/execution/HtmlArtifactFrame';
import { MarkdownContent } from '../../../shared/execution/MarkdownContent';
import { Action, Modal } from '../../../ui/components';
import { Icon } from '../../../ui/icons';
import { ErrorNotice, Loading } from '../../../ui/live';
import { toast } from '../../../ui/toast';
import { formatFileBytes, formatFullFileTimestamp, utf8ToBase64, type WorkspaceTreeEntry } from './file-format';

type PreviewKind = 'image' | 'video' | 'pdf' | 'markdown' | 'text' | 'html' | 'sheet' | 'docx' | 'pptx' | 'unsupported';

export interface WorkspaceFilePreviewData {
  path: string;
  displayPath: string;
  name: string;
  mimeType?: string;
  bytes: number;
  mtimeMs?: number;
  writable: boolean;
  editable: boolean;
  previewKind: PreviewKind;
  dataUrl?: string;
  text?: string;
  language?: string;
  truncated?: boolean;
  sheet?: LibraryPreviewSheetData;
  docx?: LibraryPreviewDocxData;
  pptx?: LibraryPreviewPptxData;
  renderedHtml?: string;
  blockedExternalCount?: number;
  blockedExternalOrigins?: string[];
  reason?: string;
}

/**
 * Unified workspace file preview & lightweight editor modal.
 * Supports images/SVG, local PDF streaming (`tidehand-preview://`), Markdown (rendered/edit),
 * zero-egress HTML sandbox, Office documents (XLSX/CSV/TSV/DOCX/PPTX), and UTF-8 code/text
 * editing with Cmd/Ctrl+S save and quick Finder/External/Copy/@-mention actions.
 */
export function WorkspaceFilePreviewModal(props: {
  botId: string;
  entry: WorkspaceTreeEntry;
  archived?: boolean;
  canMention: boolean;
  onInsertMention?: (entry: WorkspaceTreeEntry) => void;
  onReveal?: (entry: WorkspaceTreeEntry) => void;
  onOpenExternal?: (entry: WorkspaceTreeEntry) => void;
  onCopyPath?: (entry: WorkspaceTreeEntry, mode: 'relative' | 'absolute') => void;
  onSaved?: () => void;
  onClose: () => void;
}) {
  const { t, language, formatError } = usePreferences();
  const remote = useRemoteContext();
  const [data, setData] = createSignal<WorkspaceFilePreviewData>();
  const [loading, setLoading] = createSignal(true);
  const [loadError, setLoadError] = createSignal<unknown>();
  const [selectedSheet, setSelectedSheet] = createSignal<string | undefined>();
  const [viewMode, setViewMode] = createSignal<'preview' | 'edit'>('preview');
  const [draft, setDraft] = createSignal('');
  const [savedFlag, setSavedFlag] = createSignal(false);
  const [imageError, setImageError] = createSignal(false);
  const [pdfUrl, setPdfUrl] = createSignal<string>();
  const [pdfError, setPdfError] = createSignal(false);
  const [videoUrl, setVideoUrl] = createSignal<string>();
  const [videoError, setVideoError] = createSignal(false);
  const [allowExternalAssets, setAllowExternalAssets] = createSignal(false);
  const saveAction = createHostAction();

  let fetchEpoch = 0;

  async function loadPreview(sheet?: string) {
    const epoch = ++fetchEpoch;
    setLoading(true);
    setLoadError(undefined);
    setImageError(false);
    setPdfError(false);
    setVideoError(false);
    setAllowExternalAssets(false);
    const loadForPath = async (targetPath: string, relPath: string) => {
      if (remote.isRemote()) {
        const res = await invoke<{
          path: string;
          displayPath: string;
          name: string;
          text: string;
          bytes: number;
          writable: boolean;
        }>('workspace.readFile', {
          botId: props.botId,
          path: targetPath,
          relativePath: relPath,
        });
        if (epoch !== fetchEpoch) return;
        const isMd = /\.(md|markdown|mdx)$/i.test(res.name);
        const isHtml = /\.html?$/i.test(res.name);
        const external = isHtml ? detectExternalHtmlResources(res.text) : { count: 0, origins: [] };
        const payload: WorkspaceFilePreviewData = {
          path: res.path,
          displayPath: res.displayPath,
          name: res.name,
          bytes: res.bytes,
          mtimeMs: props.entry.mtimeMs,
          writable: false,
          editable: false,
          previewKind: isMd ? 'markdown' : isHtml ? 'html' : 'text',
          text: res.text,
          ...(external.count > 0
            ? { blockedExternalCount: external.count, blockedExternalOrigins: external.origins }
            : {}),
        };
        setData(payload);
        setDraft(res.text);
        setViewMode(isMd || isHtml ? 'preview' : 'edit');
        return;
      }

      const res = await invoke<WorkspaceFilePreviewData>('workspace.previewFile', {
        botId: props.botId,
        path: targetPath,
        relativePath: relPath,
        ...(sheet ? { sheet } : {}),
      });
      if (epoch !== fetchEpoch) return;
      setData(res);
      setDraft(res.text ?? '');
      setSavedFlag(false);
      // Default text/code files directly into editor view; Markdown/HTML/SVG open in rendered preview.
      if (res.previewKind === 'text') {
        setViewMode('edit');
      } else {
        setViewMode('preview');
      }
    };

    try {
      await loadForPath(props.entry.path || props.entry.displayPath, props.entry.displayPath);
    } catch (err) {
      if (epoch !== fetchEpoch) return;
      const query = props.entry.displayPath || props.entry.path;
      if (query) {
        try {
          const resolved = await invoke<{ found: boolean; path?: string; relativePath?: string }>(
            'workspace.resolveSessionFile',
            { botId: props.botId, query },
          );
          if (epoch !== fetchEpoch) return;
          if (resolved.found && resolved.path) {
            await loadForPath(resolved.path, resolved.relativePath ?? query);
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
    () => ({ path: props.entry.displayPath, sheet: selectedSheet() }),
    ({ sheet }) => {
      void loadPreview(sheet);
    },
  );

  // Register local PDFs via `tidehand-preview://` for smooth streaming up to 30 MiB.
  createEffect(
    () => ({
      kind: data()?.previewKind,
      path: data()?.path,
      dataUrl: data()?.dataUrl,
      name: data()?.name,
      isRemote: remote.isRemote(),
    }),
    ({ kind, path, dataUrl, name, isRemote }) => {
      if (kind !== 'pdf') {
        setPdfUrl(undefined);
        setPdfError(false);
        return;
      }
      let cancelled = false;
      setPdfError(false);
      const register = async () => {
        if (!isRemote && path) {
          return invoke<{ url: string }>('previewProtocol.registerWorkspaceFile', {
            botId: props.botId,
            path,
          });
        }
        if (dataUrl) {
          return invoke<{ url: string }>('previewProtocol.registerDataUrl', {
            dataUrl,
            name: name || 'document.pdf',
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

  // Register local videos via `tidehand-preview://` for smooth HTTP Range streaming up to 50 MiB.
  createEffect(
    () => ({
      kind: data()?.previewKind,
      path: data()?.path,
      isRemote: remote.isRemote(),
    }),
    ({ kind, path, isRemote }) => {
      if (kind !== 'video' || isRemote || !path) {
        setVideoUrl(undefined);
        setVideoError(false);
        return;
      }
      let cancelled = false;
      setVideoError(false);
      void invoke<{ url: string }>('previewProtocol.registerWorkspaceFile', {
        botId: props.botId,
        path,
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

  const canEdit = () => Boolean(data()?.editable && !props.archived && !remote.isRemote());
  const isDirty = () => canEdit() && draft() !== (data()?.text ?? '');
  const hasDualMode = () => {
    const d = data();
    if (!d) return false;
    return (
      d.previewKind === 'markdown' ||
      d.previewKind === 'html' ||
      (d.previewKind === 'image' && typeof d.text === 'string')
    );
  };

  const htmlPreviewContent = createMemo(() => {
    const f = data();
    if (!f || f.previewKind !== 'html') return '';
    return !isDirty() && f.renderedHtml ? f.renderedHtml : draft();
  });

  const htmlExternalInfo = createMemo(() => {
    const f = data();
    if (!f || f.previewKind !== 'html') return { count: 0, origins: [] as string[] };
    if (isDirty()) return detectExternalHtmlResources(draft());
    return {
      count: f.blockedExternalCount ?? 0,
      origins: f.blockedExternalOrigins ?? [],
    };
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
          path: file.path,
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
            path: savedPath,
            relativePath: props.entry.displayPath,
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

  return (
    <Modal title={props.entry.displayPath} class="workspace-preview-modal" onClose={props.onClose}>
      <div class="workspace-preview-bar">
        <div class="workspace-preview-meta">
          <span class="workspace-preview-dot-item">
            <span class={['workspace-preview-status-dot', canEdit() ? 'is-editable' : '']} />
            <span>{canEdit() ? t('desktop.bots.editable') : t('common.state.readOnly')}</span>
          </span>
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
        onRetry={() => void loadPreview(selectedSheet())}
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
                  <Match when={file().previewKind === 'image' && file().dataUrl}>
                    <Show
                      when={!imageError()}
                      fallback={
                        <div class="workspace-preview-fallback">
                          <Icon name="alertCircle" size="md" />
                          <p class="muted">{t('common.media.imageDecodeFailed')}</p>
                        </div>
                      }
                    >
                      <div class="workspace-preview-image-wrap">
                        <img
                          src={file().dataUrl}
                          alt={file().name}
                          class="workspace-preview-image"
                          onError={() => setImageError(true)}
                        />
                      </div>
                    </Show>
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
                        allowExternalAssets={allowExternalAssets()}
                        blockedExternalCount={htmlExternalInfo().count}
                        blockedExternalOrigins={htmlExternalInfo().origins}
                        onToggleAllowExternalAssets={(next) => setAllowExternalAssets(next)}
                        onOpenExternal={
                          !remote.isRemote() && props.onOpenExternal
                            ? () => props.onOpenExternal?.(props.entry)
                            : undefined
                        }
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
