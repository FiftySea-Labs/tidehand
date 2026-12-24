import { formatCompactBytes } from '@tidehand/i18n';
import { createEffect, createSignal, For, Show } from 'solid-js';
import type { AttachmentMeta, ObjectRef } from '../../../shared/host';
import type { LibraryPreviewDocxData, LibraryPreviewPptxData, LibraryPreviewSheetData } from '../../../shared/library';
import {
  isSubImageCrop,
  summarizeAnnotationRegions,
  type ImageAnnotationItem,
  type ImageCropRegion,
} from '../../../shared/image-annotation';
import { createHostQuery, invoke } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Action, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { ErrorNotice, Loading } from '../../ui/live';
import { createKeyedEffect } from '../../ui/reactivity';
import { annotatedFileName, burnAnnotationsToPng } from './annotation-burn-in';
import { getDraftCropRegion, setDraftCropRegion } from './annotation-crop-store';
import { HtmlArtifactFrame } from './HtmlArtifactFrame';
import { ImageAnnotator } from './ImageAnnotator';
import { MarkdownContent } from './MarkdownContent';

type AttachmentPayload = {
  meta: AttachmentMeta;
  previewKind?: 'image' | 'video' | 'pdf' | 'markdown' | 'text' | 'html' | 'sheet' | 'docx' | 'pptx' | 'unsupported';
  text?: string;
  language?: string;
  truncated?: boolean;
  dataUrl?: string;
  previewUrl?: string;
  sheet?: LibraryPreviewSheetData;
  docx?: LibraryPreviewDocxData;
  pptx?: LibraryPreviewPptxData;
};

export type ArtifactPreviewTarget = {
  id: string;
  runId: string;
  name: string;
  bytes?: number;
};

export function formatBytes(bytes: number): string {
  return formatCompactBytes(bytes);
}

/**
 * Safe in-app preview modal shared by BOT attachments and Flow run artifacts.
 * Reuses the unified file preview pipeline for images/SVG, PDF (via `tidehand-preview://`),
 * XLSX/CSV/TSV spreadsheets, DOCX paragraphs, PPTX slides, Markdown rendered/source views,
 * zero-egress HTML sandboxes, and code/text inspection, with non-destructive image annotation.
 */
export function AttachmentPreviewModal(props: {
  owner?: ObjectRef;
  botId?: string;
  attachment?: AttachmentMeta;
  artifact?: ArtifactPreviewTarget;
  initialAnnotate?: boolean;
  isDraftAttachment?: boolean;
  initialAnnotations?: ImageAnnotationItem[];
  onSaveDraftAnnotations?: (attachmentId: string, items: ImageAnnotationItem[]) => void;
  onQuoteAnnotatedAttachment?: (attachment: AttachmentMeta) => void;
  onClose: () => void;
}) {
  const { t } = usePreferences();
  const resolvedOwner = (): ObjectRef | undefined =>
    props.owner ?? (props.botId ? { kind: 'bot', id: props.botId } : undefined);
  const isArtifact = () => !!props.artifact;
  const remote = useRemoteContext();
  const title = () => props.artifact?.name ?? props.attachment?.name ?? '';
  const [annotating, setAnnotating] = createSignal(Boolean(props.initialAnnotate));
  const [burning, setBurning] = createSignal(false);
  const [annotateError, setAnnotateError] = createSignal<string>();
  const [imageError, setImageError] = createSignal(false);
  const [pdfPreviewUrl, setPdfPreviewUrl] = createSignal<string>();
  const [pdfPreviewError, setPdfPreviewError] = createSignal(false);
  const [videoPreviewUrl, setVideoPreviewUrl] = createSignal<string>();
  const [videoPreviewError, setVideoPreviewError] = createSignal(false);
  const [videoDecodeError, setVideoDecodeError] = createSignal(false);
  const [selectedSheet, setSelectedSheet] = createSignal<string | undefined>(undefined);
  const [markdownMode, setMarkdownMode] = createSignal<'rendered' | 'source'>('rendered');
  const [svgMode, setSvgMode] = createSignal<'preview' | 'source'>('preview');

  createKeyedEffect(
    () => props.attachment?.id ?? props.artifact?.id,
    () => {
      setAnnotating(Boolean(props.initialAnnotate));
      setAnnotateError(undefined);
      setImageError(false);
      setPdfPreviewUrl(undefined);
      setPdfPreviewError(false);
      setVideoPreviewUrl(undefined);
      setVideoPreviewError(false);
      setVideoDecodeError(false);
      setSelectedSheet(undefined);
      setMarkdownMode('rendered');
      setSvgMode('preview');
    },
  );

  const attachmentPayload = createHostQuery<AttachmentPayload>('attachments.read', () =>
    props.attachment && resolvedOwner()
      ? {
          owner: resolvedOwner(),
          attachmentId: props.attachment.id,
          ...(selectedSheet() ? { sheet: selectedSheet() } : {}),
        }
      : undefined,
  );
  const artifactPayload = createHostQuery<AttachmentPayload>('artifacts.read', () =>
    props.artifact
      ? {
          runId: props.artifact.runId,
          artifactId: props.artifact.id,
          ...(selectedSheet() ? { sheet: selectedSheet() } : {}),
        }
      : undefined,
  );

  const payload = () => (isArtifact() ? artifactPayload : attachmentPayload);
  const displayMeta = () => payload().data()?.meta ?? props.attachment;
  const effectivePreviewKind = () => {
    const d = payload().data();
    if (!d) return undefined;
    if (d.previewKind) return d.previewKind;
    if (d.meta.kind === 'image') return 'image';
    if (d.meta.kind === 'pdf') return 'pdf';
    if (d.meta.kind === 'text') return 'text';
    return 'unsupported';
  };
  const isSvgAttachment = () =>
    displayMeta()?.mimeType?.toLowerCase() === 'image/svg+xml' || /\.svg$/i.test(displayMeta()?.name ?? '');

  // Register PDFs on the CSP-allowed `tidehand-preview://` protocol instead of blocked `data:` iframes.
  // Local mode avoids watching `dataUrl` so PDFs up to 30 MiB stream directly without double registration.
  createEffect(
    () => {
      const isRemote = remote.isRemote();
      return {
        kind: effectivePreviewKind(),
        name: displayMeta()?.name ?? title(),
        dataUrl: isRemote ? payload().data()?.dataUrl : undefined,
        loading: payload().loading(),
        isRemote,
        attId: props.attachment?.id,
        owner: resolvedOwner(),
        artId: props.artifact?.id,
        artRunId: props.artifact?.runId,
      };
    },
    ({ kind, name, dataUrl, loading, isRemote, attId, owner, artId, artRunId }) => {
      if (kind !== 'pdf') {
        setPdfPreviewUrl(undefined);
        setPdfPreviewError(false);
        return;
      }
      if (isRemote && loading && !dataUrl) {
        setPdfPreviewError(false);
        return;
      }
      let cancelled = false;
      setPdfPreviewError(false);
      const register = async (): Promise<{ url: string }> => {
        if (!isRemote) {
          if (artId && artRunId) {
            return invoke<{ id: string; url: string }>('previewProtocol.registerArtifact', {
              runId: artRunId,
              artifactId: artId,
            });
          }
          if (attId && owner) {
            return invoke<{ id: string; url: string }>('previewProtocol.registerAttachment', {
              owner,
              attachmentId: attId,
            });
          }
        }
        if (dataUrl) {
          return invoke<{ id: string; url: string }>('previewProtocol.registerDataUrl', {
            dataUrl,
            name: name || 'document.pdf',
          });
        }
        throw new Error('PDF_UNAVAILABLE');
      };
      void register()
        .then((res) => {
          if (!cancelled) setPdfPreviewUrl(res.url);
        })
        .catch(() => {
          if (!cancelled) {
            setPdfPreviewUrl(undefined);
            setPdfPreviewError(true);
          }
        });
      return () => {
        cancelled = true;
      };
    },
  );

  // Stream video attachments/artifacts over the isolated `tidehand-preview://` Range protocol.
  createEffect(
    () => {
      const isRemote = remote.isRemote();
      return {
        kind: effectivePreviewKind(),
        previewUrl: payload().data()?.previewUrl,
        loading: isRemote ? payload().loading() : false,
        isRemote,
        attId: props.attachment?.id,
        owner: resolvedOwner(),
        artId: props.artifact?.id,
        artRunId: props.artifact?.runId,
      };
    },
    ({ kind, previewUrl, loading, isRemote, attId, owner, artId, artRunId }) => {
      if (kind !== 'video') {
        setVideoPreviewUrl(undefined);
        setVideoPreviewError(false);
        setVideoDecodeError(false);
        return;
      }
      if (previewUrl) {
        setVideoPreviewError(false);
        setVideoDecodeError(false);
        setVideoPreviewUrl(previewUrl);
        return;
      }
      if (isRemote) {
        if (!loading) {
          setVideoPreviewUrl(undefined);
          setVideoPreviewError(true);
        }
        return;
      }
      let cancelled = false;
      setVideoPreviewError(false);
      setVideoDecodeError(false);
      const register = async (): Promise<{ url: string }> => {
        if (artId && artRunId) {
          return invoke<{ id: string; url: string }>('previewProtocol.registerArtifact', {
            runId: artRunId,
            artifactId: artId,
          });
        }
        if (attId && owner) {
          return invoke<{ id: string; url: string }>('previewProtocol.registerAttachment', {
            owner,
            attachmentId: attId,
          });
        }
        throw new Error('VIDEO_UNAVAILABLE');
      };
      void register()
        .then((res) => {
          if (!cancelled) setVideoPreviewUrl(res.url);
        })
        .catch(() => {
          if (!cancelled) {
            setVideoPreviewUrl(undefined);
            setVideoPreviewError(true);
          }
        });
      return () => {
        cancelled = true;
      };
    },
  );

  const canAnnotate = () =>
    !isArtifact() &&
    displayMeta()?.kind === 'image' &&
    !isSvgAttachment() &&
    Boolean(payload().data()?.dataUrl) &&
    Boolean(props.isDraftAttachment ? props.onSaveDraftAnnotations : props.onQuoteAnnotatedAttachment);

  function revealOrExport() {
    if (props.artifact) {
      void invoke('artifacts.export', { runId: props.artifact.runId, artifactId: props.artifact.id }).catch(() => {});
      return;
    }
    const owner = resolvedOwner();
    if (!owner || !props.attachment) return;
    const action = remote.isRemote() ? 'attachments.export' : 'attachments.reveal';
    void invoke(action, { owner, attachmentId: props.attachment.id }).catch(() => {});
  }

  async function handleAnnotationCommit(items: ImageAnnotationItem[], cropRegion?: ImageCropRegion) {
    if (!props.attachment) return;
    setAnnotateError(undefined);
    const activeCrop = isSubImageCrop(cropRegion) ? cropRegion : undefined;
    if (props.isDraftAttachment && props.onSaveDraftAnnotations) {
      setDraftCropRegion(props.attachment.id, activeCrop);
      props.onSaveDraftAnnotations(props.attachment.id, items);
      props.onClose();
      return;
    }
    if (!props.onQuoteAnnotatedAttachment) return;
    if (!items.length && !activeCrop) {
      setAnnotating(false);
      return;
    }
    const owner = resolvedOwner();
    const dataUrl = payload().data()?.dataUrl;
    if (!owner || !dataUrl) {
      setAnnotateError(t('desktop.execution.originalImageUnavailableForBurn'));
      return;
    }
    setBurning(true);
    try {
      const burned = await burnAnnotationsToPng(dataUrl, items, {
        ...(activeCrop ? { cropRegion: activeCrop } : {}),
      });
      const summary = summarizeAnnotationRegions(items, {
        ...(burned.cropRegion
          ? {
              cropRegion: burned.cropRegion,
              ...(burned.originalWidth && burned.originalHeight
                ? { originalDimensions: { width: burned.originalWidth, height: burned.originalHeight } }
                : {}),
              croppedDimensions: { width: burned.width, height: burned.height },
            }
          : {}),
      });
      const staged = await invoke<AttachmentMeta>('attachments.stageFromData', {
        owner,
        name: annotatedFileName(props.attachment.name),
        mimeType: 'image/png',
        base64: burned.base64,
        annotationSummary: summary,
        originalAttachmentId: props.attachment.id,
      });
      props.onQuoteAnnotatedAttachment(staged);
      props.onClose();
    } catch {
      setAnnotateError(t('desktop.execution.failedToRenderAnnotatedImage'));
    } finally {
      setBurning(false);
    }
  }

  return (
    <Modal title={title()} class="modal-wide" onClose={props.onClose}>
      <div class="attachment-preview-body">
        <div class="attachment-preview-meta">
          <span class="muted">
            <Show when={displayMeta()}>{(meta) => `${meta().mimeType} · ${formatBytes(meta().bytes)}`}</Show>
          </span>
          <div class="attachment-preview-actions">
            <Show when={canAnnotate()}>
              <Action
                icon="edit"
                primary={annotating()}
                onClick={() => {
                  setAnnotateError(undefined);
                  setAnnotating((v) => !v);
                }}
              >
                {annotating() ? t('desktop.execution.exitAnnotate') : t('desktop.execution.annotate')}
              </Action>
            </Show>
            <Action icon={isArtifact() || remote.isRemote() ? 'upload' : 'folder'} onClick={revealOrExport}>
              {isArtifact()
                ? t('desktop.execution.exportFile')
                : remote.isRemote()
                  ? t('desktop.execution.saveToThisMac')
                  : t('desktop.execution.showInFinder')}
            </Action>
          </div>
        </div>
        <Show when={displayMeta()?.dangerous}>
          <p class="attachment-danger-note">{t('desktop.execution.executableFileDirectLaunchIs')}</p>
        </Show>
        <Show when={annotateError()}>
          {(err) => (
            <p class="attachment-danger-note" role="alert">
              {err()}
            </p>
          )}
        </Show>
        <Loading active={payload().loading()} />
        <ErrorNotice error={payload().error()} onRetry={payload().refresh} />
        <Show when={payload().data()}>
          {(data) => (
            <>
              <Show when={effectivePreviewKind() === 'image' && data().dataUrl}>
                <Show when={isSvgAttachment() && data().text !== undefined}>
                  <div class="attachment-mode-bar">
                    <button
                      type="button"
                      class={['md-code-copy', { 'is-active': svgMode() === 'preview' }]}
                      aria-pressed={svgMode() === 'preview' ? 'true' : 'false'}
                      onClick={() => setSvgMode('preview')}
                    >
                      <span>{t('common.action.preview')}</span>
                    </button>
                    <button
                      type="button"
                      class={['md-code-copy', { 'is-active': svgMode() === 'source' }]}
                      aria-pressed={svgMode() === 'source' ? 'true' : 'false'}
                      onClick={() => setSvgMode('source')}
                    >
                      <span>{t('desktop.execution.code')}</span>
                    </button>
                  </div>
                </Show>
                <Show
                  when={!isSvgAttachment() || svgMode() === 'preview'}
                  fallback={
                    <pre class="attachment-text-preview">
                      <code>{data().text}</code>
                    </pre>
                  }
                >
                  <Show
                    when={annotating() && canAnnotate() && !imageError()}
                    fallback={
                      <Show
                        when={!imageError()}
                        fallback={
                          <div class="attachment-image-error-card" role="alert">
                            <Icon name="alertCircle" size="md" />
                            <div class="attachment-image-error-copy">
                              <strong>{data().meta.name}</strong>
                              <span class="muted">{t('common.media.imageDecodeFailed')}</span>
                            </div>
                            <Action
                              onClick={() => {
                                setImageError(false);
                                payload().refresh();
                              }}
                            >
                              {t('common.action.retry')}
                            </Action>
                          </div>
                        }
                      >
                        <div class="attachment-lightbox-stage">
                          <img
                            src={data().dataUrl}
                            alt={data().meta.name}
                            class="attachment-lightbox-img"
                            onError={() => setImageError(true)}
                          />
                        </div>
                      </Show>
                    }
                  >
                    <ImageAnnotator
                      dataUrl={data().dataUrl!}
                      alt={data().meta.name}
                      initialItems={props.initialAnnotations}
                      initialCropRegion={
                        props.isDraftAttachment && props.attachment
                          ? getDraftCropRegion(props.attachment.id)
                          : undefined
                      }
                      committing={burning()}
                      commitLabel={
                        props.isDraftAttachment ? t('common.action.done') : t('desktop.execution.quoteToComposer')
                      }
                      onCommit={(items, crop) => void handleAnnotationCommit(items, crop)}
                      onCancel={() => setAnnotating(false)}
                    />
                  </Show>
                </Show>
              </Show>

              <Show when={effectivePreviewKind() === 'html' && data().text !== undefined}>
                <HtmlArtifactFrame
                  title={data().meta.name}
                  html={data().text!}
                  initialHeight={480}
                  defaultView="preview"
                />
              </Show>

              <Show when={effectivePreviewKind() === 'markdown' && data().text !== undefined}>
                <div class="attachment-mode-bar">
                  <button
                    type="button"
                    class={['md-code-copy', { 'is-active': markdownMode() === 'rendered' }]}
                    aria-pressed={markdownMode() === 'rendered' ? 'true' : 'false'}
                    onClick={() => setMarkdownMode('rendered')}
                  >
                    <span>{t('desktop.library.renderedView')}</span>
                  </button>
                  <button
                    type="button"
                    class={['md-code-copy', { 'is-active': markdownMode() === 'source' }]}
                    aria-pressed={markdownMode() === 'source' ? 'true' : 'false'}
                    onClick={() => setMarkdownMode('source')}
                  >
                    <span>{t('desktop.library.sourceView')}</span>
                  </button>
                </div>
                <Show
                  when={markdownMode() === 'rendered'}
                  fallback={
                    <pre class="attachment-text-preview">
                      <code>{data().text}</code>
                    </pre>
                  }
                >
                  <div class="attachment-md-preview">
                    <MarkdownContent text={data().text!} workspaceOwner={resolvedOwner()} />
                  </div>
                </Show>
                <Show when={data().truncated}>
                  <p class="muted">{t('desktop.execution.previewTruncatedForDisplay')}</p>
                </Show>
              </Show>

              <Show when={effectivePreviewKind() === 'sheet' && data().sheet}>
                {(sheet) => (
                  <>
                    <div class="attachment-mode-bar">
                      <For each={sheet().sheets}>
                        {(sheetName) => (
                          <button
                            type="button"
                            class={['md-code-copy', { 'is-active': sheet().activeSheet === sheetName }]}
                            aria-pressed={sheet().activeSheet === sheetName ? 'true' : 'false'}
                            onClick={() => setSelectedSheet(sheetName)}
                          >
                            <span>{sheetName}</span>
                          </button>
                        )}
                      </For>
                      <span class="muted attachment-mode-meta">
                        {t('desktop.library.rowsCount', {
                          shown: sheet().rows.length,
                          total: sheet().totalRows,
                        })}
                      </span>
                    </div>
                    <div class="attachment-sheet-wrap">
                      <table class="md-table">
                        <Show when={sheet().rows.length > 0}>
                          <thead>
                            <tr>
                              <For each={sheet().rows[0]}>{(cell) => <th title={cell}>{cell || '—'}</th>}</For>
                            </tr>
                          </thead>
                        </Show>
                        <tbody>
                          <For each={sheet().rows.slice(1)}>
                            {(row) => (
                              <tr>
                                <For each={row}>{(cell) => <td title={cell}>{cell}</td>}</For>
                              </tr>
                            )}
                          </For>
                        </tbody>
                      </table>
                    </div>
                  </>
                )}
              </Show>

              <Show when={effectivePreviewKind() === 'docx' && data().docx}>
                {(docx) => (
                  <>
                    <div class="attachment-docx-preview">
                      <For each={docx().paragraphs}>{(para) => <p>{para}</p>}</For>
                    </div>
                    <Show when={docx().truncated}>
                      <p class="muted">{t('desktop.execution.previewTruncatedForDisplay')}</p>
                    </Show>
                  </>
                )}
              </Show>

              <Show when={effectivePreviewKind() === 'pptx' && data().pptx}>
                {(pptx) => (
                  <>
                    <div class="attachment-mode-bar">
                      <span class="muted">{t('desktop.library.slidesCount', { count: pptx().slides.length })}</span>
                    </div>
                    <div class="attachment-pptx-preview">
                      <For each={pptx().slides}>
                        {(slide) => (
                          <div class="attachment-slide-card">
                            <span class="muted attachment-slide-idx">
                              {t('desktop.library.slideNumber', { index: slide.index })}
                            </span>
                            <strong>{slide.title}</strong>
                            <Show when={slide.lines.length > 0}>
                              <ul>
                                <For each={slide.lines}>{(line) => <li>{line}</li>}</For>
                              </ul>
                            </Show>
                          </div>
                        )}
                      </For>
                    </div>
                  </>
                )}
              </Show>

              <Show when={effectivePreviewKind() === 'text' && data().text !== undefined}>
                <pre class="attachment-text-preview">
                  <code>{data().text}</code>
                </pre>
                <Show when={data().truncated}>
                  <p class="muted">{t('desktop.execution.previewTruncatedForDisplay')}</p>
                </Show>
              </Show>

              <Show when={effectivePreviewKind() === 'video'}>
                <Show
                  when={videoPreviewUrl() && !videoDecodeError()}
                  fallback={
                    <Show when={videoPreviewError() || videoDecodeError()} fallback={<Loading active />}>
                      <div class="attachment-image-error-card" role="alert">
                        <Icon name="alertCircle" size="md" />
                        <div class="attachment-image-error-copy">
                          <strong>{data().meta.name}</strong>
                          <span class="muted">
                            {videoDecodeError()
                              ? t('common.media.videoDecodeFailed')
                              : t('common.media.videoUnavailable')}
                          </span>
                        </div>
                        <Action
                          onClick={() => {
                            setVideoDecodeError(false);
                            setVideoPreviewError(false);
                            payload().refresh();
                          }}
                        >
                          {t('common.action.retry')}
                        </Action>
                      </div>
                    </Show>
                  }
                >
                  <div class="attachment-video-stage">
                    <video
                      class="attachment-video-player"
                      src={videoPreviewUrl()}
                      controls
                      preload="metadata"
                      playsinline
                      onError={() => setVideoDecodeError(true)}
                    />
                  </div>
                </Show>
              </Show>

              <Show when={effectivePreviewKind() === 'pdf'}>
                <Show
                  when={pdfPreviewUrl()}
                  fallback={
                    <Show when={pdfPreviewError()} fallback={<Loading active />}>
                      <p class="muted">{t('common.media.pdfUnavailable')}</p>
                    </Show>
                  }
                >
                  {(url) => <iframe class="attachment-pdf-frame" src={url()} title={data().meta.name} />}
                </Show>
              </Show>

              <Show when={effectivePreviewKind() === 'unsupported'}>
                <p class="muted">
                  {isArtifact()
                    ? t('desktop.execution.inlinePreviewIsNotAvailable')
                    : t('desktop.execution.inlinePreviewIsNotAvailable2')}
                </p>
              </Show>
            </>
          )}
        </Show>
      </div>
    </Modal>
  );
}
