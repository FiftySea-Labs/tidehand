import { createEffect, createSignal, Show } from 'solid-js';
import type { AttachmentMeta, ObjectRef } from '../../../shared/host';
import { summarizeAnnotationRegions, type ImageAnnotationItem } from '../../../shared/image-annotation';
import { createHostQuery, invoke } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Action, Modal } from '../../ui/components';
import { ErrorNotice, Loading } from '../../ui/live';
import { annotatedFileName, burnAnnotationsToPng } from './annotation-burn-in';
import { ImageAnnotator } from './ImageAnnotator';

type AttachmentPayload = {
  meta: AttachmentMeta;
  text?: string;
  truncated?: boolean;
  dataUrl?: string;
};

export type ArtifactPreviewTarget = {
  id: string;
  runId: string;
  name: string;
  bytes?: number;
};

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Safe in-app preview modal shared by BOT attachments and Flow run artifacts
 * for image, text, and PDF inspection, with non-destructive hand-drawn image annotation.
 * Dangerous executable extensions are never launched directly.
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
  const { tr } = usePreferences();
  const resolvedOwner = (): ObjectRef | undefined =>
    props.owner ?? (props.botId ? { kind: 'bot', id: props.botId } : undefined);
  const isArtifact = () => !!props.artifact;
  const remote = useRemoteContext();
  const title = () => props.artifact?.name ?? props.attachment?.name ?? '';
  const [annotating, setAnnotating] = createSignal(Boolean(props.initialAnnotate));
  const [burning, setBurning] = createSignal(false);
  const [annotateError, setAnnotateError] = createSignal<string>();

  createEffect(
    () => props.attachment?.id,
    () => {
      setAnnotating(Boolean(props.initialAnnotate));
      setAnnotateError(undefined);
    },
  );

  const attachmentPayload = createHostQuery<AttachmentPayload>('attachments.read', () =>
    props.attachment && resolvedOwner() ? { owner: resolvedOwner(), attachmentId: props.attachment.id } : undefined,
  );
  const artifactPayload = createHostQuery<AttachmentPayload>('artifacts.read', () =>
    props.artifact ? { runId: props.artifact.runId, artifactId: props.artifact.id } : undefined,
  );

  const payload = () => (isArtifact() ? artifactPayload : attachmentPayload);
  const displayMeta = () => payload().data()?.meta ?? props.attachment;
  const canAnnotate = () =>
    !isArtifact() &&
    displayMeta()?.kind === 'image' &&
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

  async function handleAnnotationCommit(items: ImageAnnotationItem[]) {
    if (!props.attachment) return;
    setAnnotateError(undefined);
    if (props.isDraftAttachment && props.onSaveDraftAnnotations) {
      props.onSaveDraftAnnotations(props.attachment.id, items);
      props.onClose();
      return;
    }
    if (!props.onQuoteAnnotatedAttachment) return;
    if (!items.length) {
      setAnnotating(false);
      return;
    }
    const owner = resolvedOwner();
    const dataUrl = payload().data()?.dataUrl;
    if (!owner || !dataUrl) {
      setAnnotateError(tr('Original image unavailable for burn-in.', '原图不可用，无法烧录标注。'));
      return;
    }
    setBurning(true);
    try {
      const burned = await burnAnnotationsToPng(dataUrl, items);
      const summary = summarizeAnnotationRegions(items);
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
      setAnnotateError(tr('Failed to render annotated image. Please retry.', '烧录标注图片失败，请重试。'));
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
                {annotating() ? tr('Exit annotate', '退出标注') : tr('Annotate', '标注')}
              </Action>
            </Show>
            <Action icon={isArtifact() || remote.isRemote() ? 'upload' : 'folder'} onClick={revealOrExport}>
              {isArtifact()
                ? tr('Export file', '导出文件')
                : remote.isRemote()
                  ? tr('Save to this Mac', '保存到本机')
                  : tr('Show in Finder', '在访达中显示')}
            </Action>
          </div>
        </div>
        <Show when={displayMeta()?.dangerous}>
          <p class="attachment-danger-note">
            {tr(
              'Executable file: direct launch is disabled for safety.',
              '可执行文件：出于安全考虑，禁止在应用内直接运行。',
            )}
          </p>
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
              <Show when={data().meta.kind === 'image' && data().dataUrl}>
                <Show
                  when={annotating() && canAnnotate()}
                  fallback={
                    <div class="attachment-lightbox-stage">
                      <img src={data().dataUrl} alt={data().meta.name} class="attachment-lightbox-img" />
                    </div>
                  }
                >
                  <ImageAnnotator
                    dataUrl={data().dataUrl!}
                    alt={data().meta.name}
                    initialItems={props.initialAnnotations}
                    committing={burning()}
                    commitLabel={props.isDraftAttachment ? tr('Done', '完成') : tr('Quote to composer', '引用至输入框')}
                    onCommit={(items) => void handleAnnotationCommit(items)}
                    onCancel={() => setAnnotating(false)}
                  />
                </Show>
              </Show>
              <Show when={data().meta.kind === 'text' && data().text !== undefined}>
                <pre class="attachment-text-preview">
                  <code>{data().text}</code>
                </pre>
                <Show when={data().truncated}>
                  <p class="muted">{tr('Preview truncated for display.', '文件内容较长，已截断预览。')}</p>
                </Show>
              </Show>
              <Show when={data().meta.kind === 'pdf' && data().dataUrl}>
                <iframe class="attachment-pdf-frame" src={data().dataUrl} title={data().meta.name} />
              </Show>
              <Show when={data().meta.kind === 'file' || (!data().dataUrl && data().text === undefined)}>
                <p class="muted">
                  {isArtifact()
                    ? tr(
                        'Inline preview is not available for this file type. Use Export file to inspect it locally.',
                        '此文件类型暂不支持内联预览，可点击「导出文件」保存到本地查看。',
                      )
                    : tr(
                        'Inline preview is not available for this file type. Use Show in Finder to inspect it.',
                        '此文件类型暂不支持内联预览，可点击「在访达中显示」查看原件。',
                      )}
                </p>
              </Show>
            </>
          )}
        </Show>
      </div>
    </Modal>
  );
}
