import { createEffect, createSignal, For, Match, Show, Switch } from 'solid-js';
import { createKeyedEffect } from '../../ui/reactivity';
import type { LibraryItem, LibraryPreviewPayload } from '../../../shared/library';
import { createHostQuery, invoke } from '../../app/host';
import { go } from '../../app/navigation';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { HtmlArtifactFrame } from '../../shared/execution/HtmlArtifactFrame';
import { MarkdownContent } from '../../shared/execution/MarkdownContent';
import { Action, IconButton, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { ErrorNotice, Loading } from '../../ui/live';
import {
  formatLibraryBytes,
  formatLibraryTime,
  formatShortRunId,
  originBadgeLabel,
  prepareProvenanceJump,
} from './library-helpers';

/**
 * Right Quiet Inspector for a selected Library item:
 * primary reuse CTA, inline zero-dependency preview stage (images, Markdown, code, PDF,
 * sandboxed HTML, XLSX/CSV sheets, DOCX paragraphs, PPTX slides), fullscreen modal trigger,
 * and borderless provenance & SHA-256 verification details.
 */
export function LibraryPreviewInspector(props: {
  item: LibraryItem;
  canSendToBot: boolean;
  onSendToBot: (item: LibraryItem) => void;
  onClose: () => void;
}) {
  const { t, language } = usePreferences();
  const remote = useRemoteContext();
  const [selectedSheet, setSelectedSheet] = createSignal<string | undefined>(undefined);
  const [markdownMode, setMarkdownMode] = createSignal<'rendered' | 'source'>('rendered');
  const [fullscreen, setFullscreen] = createSignal(false);
  const [actionError, setActionError] = createSignal<unknown>();
  const [busyMode, setBusyMode] = createSignal<string>();
  const [imageError, setImageError] = createSignal(false);
  const [pdfPreviewUrl, setPdfPreviewUrl] = createSignal<string>();
  const [videoPreviewUrl, setVideoPreviewUrl] = createSignal<string>();
  const [videoError, setVideoError] = createSignal(false);

  createKeyedEffect(
    () => props.item.id,
    () => {
      setSelectedSheet(undefined);
      setMarkdownMode('rendered');
      setFullscreen(false);
      setActionError(undefined);
      setImageError(false);
      setPdfPreviewUrl(undefined);
      setVideoPreviewUrl(undefined);
      setVideoError(false);
    },
  );

  const preview = createHostQuery<LibraryPreviewPayload>('library.preview', () =>
    props.item.status === 'available'
      ? {
          itemId: props.item.id,
          ...(selectedSheet() ? { sheet: selectedSheet() } : {}),
        }
      : undefined,
  );

  createEffect(
    () => {
      const isRemote = remote.isRemote();
      return {
        itemId: props.item.id,
        name: props.item.name,
        category: props.item.category,
        status: props.item.status,
        dataUrl: isRemote ? preview.data()?.dataUrl : undefined,
        previewKind: preview.data()?.previewKind,
        isRemote,
      };
    },
    ({ itemId, name, category, status, dataUrl, previewKind, isRemote }) => {
      if (status !== 'available' || (category !== 'pdf' && previewKind !== 'pdf')) {
        setPdfPreviewUrl(undefined);
        return;
      }
      let cancelled = false;
      const register = async () => {
        if (!isRemote) {
          return invoke<{ id: string; url: string }>('previewProtocol.registerLibraryItem', { itemId });
        }
        if (dataUrl) {
          return invoke<{ id: string; url: string }>('previewProtocol.registerDataUrl', { dataUrl, name });
        }
        return undefined;
      };
      void register()
        .then((res) => {
          if (!cancelled && res?.url) setPdfPreviewUrl(res.url);
        })
        .catch(() => {
          if (!cancelled) setPdfPreviewUrl(undefined);
        });
      return () => {
        cancelled = true;
      };
    },
  );

  createEffect(
    () => ({
      itemId: props.item.id,
      status: props.item.status,
      previewKind: preview.data()?.previewKind,
      previewUrl: preview.data()?.previewUrl,
      loading: preview.loading(),
      isRemote: remote.isRemote(),
    }),
    ({ itemId, status, previewKind, previewUrl, loading, isRemote }) => {
      if (status !== 'available' || previewKind !== 'video') {
        setVideoPreviewUrl(undefined);
        setVideoError(false);
        return;
      }
      if (previewUrl) {
        setVideoError(false);
        setVideoPreviewUrl(previewUrl);
        return;
      }
      if (isRemote) {
        setVideoPreviewUrl(undefined);
        if (!loading) {
          setVideoError(true);
        }
        return;
      }
      let cancelled = false;
      setVideoError(false);
      void invoke<{ id: string; url: string }>('previewProtocol.registerLibraryItem', { itemId })
        .then((res) => {
          if (!cancelled && res?.url) setVideoPreviewUrl(res.url);
        })
        .catch(() => {
          if (!cancelled) {
            setVideoPreviewUrl(undefined);
            setVideoError(true);
          }
        });
      return () => {
        cancelled = true;
      };
    },
  );

  async function runLocalOrRemoteAction(mode: 'reveal' | 'export' | 'openSystem') {
    setActionError(undefined);
    setBusyMode(mode);
    try {
      await invoke('library.revealOrOpen', {
        itemId: props.item.id,
        mode,
        ...(props.item.provenance.runId ? { runId: props.item.provenance.runId } : {}),
      });
    } catch (err) {
      setActionError(err);
    } finally {
      setBusyMode(undefined);
    }
  }

  function jumpToSource() {
    const path = prepareProvenanceJump(props.item);
    go(path);
  }

  const contextLabel = () => {
    const p = props.item.provenance;
    if (p.sourceKind === 'flow' && p.runId) {
      return t('desktop.library.runLabel', { id: formatShortRunId(p.runId) });
    }
    if (p.sessionTitle) return p.sessionTitle;
    if (props.item.entryKind === 'workspace_doc') return t('desktop.library.workspaceDocContext');
    if (p.runId) return t('desktop.library.runLabel', { id: formatShortRunId(p.runId) });
    return p.sourceName;
  };

  function renderPreviewContent(data: LibraryPreviewPayload, inModal = false) {
    return (
      <Switch fallback={<p class="library-preview-note">{t('desktop.library.previewUnavailable')}</p>}>
        <Match when={data.previewKind === 'image' && data.dataUrl}>
          <Show
            when={!imageError()}
            fallback={
              <div class="attachment-image-error-card" role="alert">
                <Icon name="alertCircle" size="md" />
                <div class="attachment-image-error-copy">
                  <strong>{data.item.name}</strong>
                  <span class="muted">{t('common.media.imageDecodeFailed')}</span>
                </div>
              </div>
            }
          >
            <div class="library-preview-image-wrap">
              <img
                src={data.dataUrl}
                alt={data.item.name}
                class={inModal ? 'attachment-lightbox-img' : 'library-preview-image'}
                onError={() => setImageError(true)}
                onClick={() => {
                  if (!inModal) setFullscreen(true);
                }}
              />
            </div>
          </Show>
        </Match>

        <Match when={data.previewKind === 'video'}>
          <Show
            when={inModal || !fullscreen()}
            fallback={<p class="library-preview-note">{t('common.action.preview')}</p>}
          >
            <Show
              when={videoPreviewUrl() && !videoError()}
              fallback={
                <Show when={videoError()} fallback={<Loading active />}>
                  <div class="attachment-image-error-card" role="alert">
                    <Icon name="alertCircle" size="md" />
                    <div class="attachment-image-error-copy">
                      <strong>{data.item.name}</strong>
                      <span class="muted">{t('common.media.videoDecodeFailed')}</span>
                    </div>
                  </div>
                </Show>
              }
            >
              <div class={inModal ? 'attachment-video-stage' : 'library-preview-video-wrap'}>
                <video
                  class={inModal ? 'attachment-video-player' : 'library-preview-video'}
                  src={videoPreviewUrl()}
                  controls
                  preload="metadata"
                  playsinline
                  onError={() => setVideoError(true)}
                />
              </div>
            </Show>
          </Show>
        </Match>

        <Match when={data.previewKind === 'pdf' && pdfPreviewUrl()}>
          <iframe
            class={inModal ? 'attachment-pdf-frame' : 'library-preview-pdf'}
            src={pdfPreviewUrl()}
            title={data.item.name}
          />
        </Match>

        <Match when={data.previewKind === 'html' && data.text !== undefined}>
          <HtmlArtifactFrame title={data.item.name} html={data.text!} initialHeight={inModal ? 520 : 280} />
        </Match>

        <Match when={data.previewKind === 'markdown' && data.text !== undefined}>
          <div class="library-preview-bar">
            <div class="library-preview-tabs">
              <button
                type="button"
                class={['library-preview-tab', { 'is-active': markdownMode() === 'rendered' }]}
                onClick={() => setMarkdownMode('rendered')}
              >
                {t('desktop.library.renderedView')}
              </button>
              <button
                type="button"
                class={['library-preview-tab', { 'is-active': markdownMode() === 'source' }]}
                onClick={() => setMarkdownMode('source')}
              >
                {t('desktop.library.sourceView')}
              </button>
            </div>
            <span>Markdown</span>
          </div>
          <Show
            when={markdownMode() === 'rendered'}
            fallback={
              <pre class="library-preview-code">
                <code>{data.text}</code>
              </pre>
            }
          >
            <div class="library-preview-md">
              <MarkdownContent text={data.text!} />
            </div>
          </Show>
          <Show when={data.truncated}>
            <p class="library-preview-note">{t('desktop.library.previewTruncated')}</p>
          </Show>
        </Match>

        <Match when={data.previewKind === 'text' && data.text !== undefined}>
          <pre class="library-preview-code">
            <code>{data.text}</code>
          </pre>
          <Show when={data.truncated}>
            <p class="library-preview-note">{t('desktop.library.previewTruncated')}</p>
          </Show>
        </Match>

        <Match when={data.previewKind === 'sheet' && data.sheet}>
          {(sheet) => (
            <>
              <div class="library-preview-bar">
                <div class="library-preview-tabs">
                  <For each={sheet().sheets}>
                    {(sheetName) => (
                      <button
                        type="button"
                        class={['library-preview-tab', { 'is-active': sheet().activeSheet === sheetName }]}
                        onClick={() => setSelectedSheet(sheetName)}
                      >
                        {sheetName}
                      </button>
                    )}
                  </For>
                </div>
                <span>
                  {t('desktop.library.rowsCount', {
                    shown: sheet().rows.length,
                    total: sheet().totalRows,
                  })}
                </span>
              </div>
              <div class="library-preview-sheet-wrap">
                <table class="library-preview-table">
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
        </Match>

        <Match when={data.previewKind === 'docx' && data.docx}>
          {(docx) => (
            <>
              <div class="library-preview-docx">
                <For each={docx().paragraphs}>{(para) => <p>{para}</p>}</For>
              </div>
              <Show when={docx().truncated}>
                <p class="library-preview-note">{t('desktop.library.previewTruncated')}</p>
              </Show>
            </>
          )}
        </Match>

        <Match when={data.previewKind === 'pptx' && data.pptx}>
          {(pptx) => (
            <>
              <div class="library-preview-bar">
                <span>{t('desktop.library.slidesCount', { count: pptx().slides.length })}</span>
              </div>
              <div class="library-preview-pptx">
                <For each={pptx().slides}>
                  {(slide) => (
                    <div class="library-slide-block">
                      <div class="library-slide-index">{t('desktop.library.slideNumber', { index: slide.index })}</div>
                      <div class="library-slide-title">{slide.title}</div>
                      <Show when={slide.lines.length > 0}>
                        <ul class="library-slide-lines">
                          <For each={slide.lines}>{(line) => <li>{line}</li>}</For>
                        </ul>
                      </Show>
                    </div>
                  )}
                </For>
              </div>
            </>
          )}
        </Match>
      </Switch>
    );
  }

  return (
    <aside class="library-inspector" aria-label={props.item.name}>
      <header class="library-inspector-head">
        <div class="library-inspector-title-wrap">
          <div class="library-inspector-title">{props.item.name}</div>
          <div class="library-inspector-sub">
            {formatLibraryBytes(props.item.bytes)} · {formatLibraryTime(props.item.createdAt, language())}
          </div>
        </div>
        <div class="library-inspector-head-actions">
          <Show when={props.item.status === 'available'}>
            <IconButton
              icon="expand"
              label={t('desktop.library.fullscreenPreview')}
              onClick={() => setFullscreen(true)}
            />
          </Show>
          <IconButton icon="close" label={t('desktop.library.closePreview')} onClick={props.onClose} />
        </div>
      </header>

      <div class="library-inspector-body">
        <div class="library-inspector-actions">
          <Show when={props.canSendToBot && props.item.status === 'available'}>
            <div class="library-primary-cta-wrap">
              <Action primary icon="send" onClick={() => props.onSendToBot(props.item)}>
                {t('desktop.library.sendToBotAction')}
              </Action>
            </div>
          </Show>
          <div class="library-secondary-cta-row">
            <Action icon="arrowUpRight" onClick={jumpToSource}>
              {t('desktop.library.openSource')}
            </Action>
            <Show
              when={
                props.item.status === 'available' && (!remote.isRemote() || props.item.entryKind !== 'workspace_doc')
              }
            >
              <Action
                icon="fileDownload"
                disabled={busyMode() === 'export'}
                onClick={() => void runLocalOrRemoteAction('export')}
              >
                {remote.isRemote() ? t('desktop.library.saveToThisMac') : t('desktop.library.exportFile')}
              </Action>
            </Show>
            <Show when={!remote.isRemote() && props.item.status === 'available'}>
              <Show
                when={!props.item.dangerous}
                fallback={
                  <Action
                    icon="folder"
                    disabled={busyMode() === 'reveal'}
                    onClick={() => void runLocalOrRemoteAction('reveal')}
                  >
                    {t('desktop.library.revealInFinder')}
                  </Action>
                }
              >
                <Action
                  icon="eye"
                  disabled={busyMode() === 'openSystem'}
                  onClick={() => void runLocalOrRemoteAction('openSystem')}
                >
                  {t('desktop.library.openInSystem')}
                </Action>
              </Show>
            </Show>
          </div>
        </div>

        <Show when={props.item.dangerous}>
          <p class="attachment-danger-note">{t('desktop.library.dangerousFileNote')}</p>
        </Show>

        <ErrorNotice error={actionError()} showCode={false} />

        <Show
          when={props.item.status === 'available'}
          fallback={
            <div class="library-preview-stage">
              <p class="library-preview-note">{t('desktop.library.missingFile')}</p>
            </div>
          }
        >
          <div class="library-preview-stage">
            <Loading active={preview.loading()} />
            <ErrorNotice error={preview.error()} showCode={false} onRetry={preview.refresh} />
            <Show when={preview.data()}>{(data) => renderPreviewContent(data(), false)}</Show>
          </div>
        </Show>

        <section class="library-kv-section">
          <h3>{t('desktop.library.sectionMeta')}</h3>
          <div class="library-kv-list">
            <div class="library-kv-row">
              <span class="library-kv-key">{t('desktop.library.metaSource')}</span>
              <button type="button" class="library-kv-link" onClick={jumpToSource}>
                <span>
                  {props.item.provenance.sourceName}
                  {props.item.provenance.sourceArchived ? ` (${t('desktop.library.sourceArchived')})` : ''}
                </span>
                <Icon name="arrowUpRight" />
              </button>
            </div>
            <div class="library-kv-row">
              <span class="library-kv-key">{t('desktop.library.metaRecord')}</span>
              <button type="button" class="library-kv-link" onClick={jumpToSource}>
                <span>{contextLabel()}</span>
                <Icon name="arrowUpRight" />
              </button>
            </div>
            <div class="library-kv-row">
              <span class="library-kv-key">{t('desktop.library.metaRole')}</span>
              <span class="library-kv-val">{originBadgeLabel(props.item, t)}</span>
            </div>
            <Show when={props.item.caption}>
              {(caption) => (
                <div class="library-kv-row">
                  <span class="library-kv-key">{t('desktop.library.metaCaption')}</span>
                  <span class="library-kv-val" title={caption()}>
                    {caption()}
                  </span>
                </div>
              )}
            </Show>
            <Show when={props.item.provenance.workspaceRelPath}>
              {(relPath) => (
                <div class="library-kv-row">
                  <span class="library-kv-key">{t('desktop.library.metaPath')}</span>
                  <span class="library-kv-val" title={relPath()}>
                    {relPath()}
                  </span>
                </div>
              )}
            </Show>
            <Show when={props.item.sha256}>
              <div class="library-kv-row">
                <span class="library-kv-key">{t('desktop.library.metaIntegrity')}</span>
                <span class="library-kv-ok">
                  <Icon name="check" />
                  <span>{t('desktop.library.shaVerified')}</span>
                </span>
              </div>
            </Show>
          </div>
        </section>
      </div>

      <Show when={fullscreen() && preview.data()}>
        {(data) => (
          <Modal title={props.item.name} class="modal-wide" onClose={() => setFullscreen(false)}>
            <div class="attachment-preview-body">{renderPreviewContent(data(), true)}</div>
          </Modal>
        )}
      </Show>
    </aside>
  );
}
