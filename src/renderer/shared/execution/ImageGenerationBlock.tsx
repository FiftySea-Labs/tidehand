import { createEffect, createSignal, For, onCleanup, Show } from 'solid-js';
import type {
  AttachmentMeta,
  ImageGenerationAspectRatio,
  ImageGenerationUiBlock,
  ObjectRef,
} from '../../../shared/host';
import { createHostQuery, invoke } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { AttachmentPreviewModal, formatBytes } from './AttachmentPreviewModal';

type AttachmentPayload = {
  meta: AttachmentMeta;
  dataUrl?: string;
};

const MATRIX_COLS = 7;
const MATRIX_ROWS = 5;
const MATRIX_DOTS = Array.from({ length: MATRIX_COLS * MATRIX_ROWS }, (_, index) => {
  const col = index % MATRIX_COLS;
  const row = Math.floor(index / MATRIX_COLS);
  const diagonal = col + row;
  const isAccent = (col === 3 && row === 2) || (col === 2 && row === 2) || (col === 4 && row === 2);
  return { index, delayMs: diagonal * 110, isAccent };
});

function stageAspectRatio(block: ImageGenerationUiBlock): string {
  if (block.status === 'failed' || block.status === 'interrupted') {
    return '3 / 1';
  }
  if (block.width && block.height && block.width > 0 && block.height > 0) {
    return `${block.width} / ${block.height}`;
  }
  const ratio: ImageGenerationAspectRatio | undefined = block.aspectRatio;
  if (ratio === 'portrait') return '4 / 5';
  if (ratio === 'landscape') return '4 / 3';
  return '4 / 3';
}

function formatElapsed(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.floor(seconds / 60);
  const rem = seconds % 60;
  return `${mins}m ${rem}s`;
}

/**
 * Renders an inline image generation stage:
 * - `generating`: calm dot-matrix pulse animation placeholder with elapsed timer (zero gradients, Reduce Motion safe)
 * - `completed`: full-bleed rendered image with hover-revealed Preview and Show in Finder actions
 * - `failed` / `interrupted`: compact calm failure banner
 */
export function ImageGenerationBlock(props: {
  block: ImageGenerationUiBlock;
  owner?: ObjectRef;
  botId?: string;
  onPreviewAttachment?: (attachment: AttachmentMeta) => void;
}) {
  const { i18nT } = usePreferences();
  const [imageError, setImageError] = createSignal(false);
  const [naturalSize, setNaturalSize] = createSignal<{ width: number; height: number }>();
  const [localPreview, setLocalPreview] = createSignal(false);
  const [elapsedSeconds, setElapsedSeconds] = createSignal(0);

  const resolvedOwner = (): ObjectRef | undefined =>
    props.owner ??
    props.block.attachment?.owner ??
    (props.botId ? { kind: 'bot', id: props.botId } : undefined) ??
    (props.block.attachment?.botId ? { kind: 'bot', id: props.block.attachment.botId } : undefined);

  const attachmentPayload = createHostQuery<AttachmentPayload>('attachments.read', () =>
    props.block.status === 'completed' && props.block.attachment && resolvedOwner()
      ? { owner: resolvedOwner(), attachmentId: props.block.attachment.id }
      : undefined,
  );

  createEffect(
    () => [props.block.attachment?.id, props.block.status] as const,
    () => {
      setImageError(false);
    },
  );

  createEffect(
    () => [props.block.status, props.block.startedAt] as const,
    ([status, startedAt]) => {
      if (status !== 'generating') {
        setElapsedSeconds(0);
        return;
      }
      const anchor = startedAt ?? Date.now();
      const tick = () => setElapsedSeconds(Math.max(0, Math.floor((Date.now() - anchor) / 1000)));
      tick();
      const timer = window.setInterval(tick, 1000);
      onCleanup(() => window.clearInterval(timer));
    },
  );

  const dataUrl = () => attachmentPayload.data()?.dataUrl;
  const isGenerating = () => props.block.status === 'generating';
  const isCompletedLoading = () =>
    props.block.status === 'completed' && Boolean(props.block.attachment) && !dataUrl() && attachmentPayload.loading();
  const hasImage = () => props.block.status === 'completed' && Boolean(dataUrl()) && !imageError();
  const isFailed = () =>
    props.block.status === 'failed' ||
    props.block.status === 'interrupted' ||
    imageError() ||
    (props.block.status === 'completed' && !isCompletedLoading() && !dataUrl());

  const dimensions = () => {
    const nat = naturalSize();
    if (nat) return nat;
    if (props.block.width && props.block.height) return { width: props.block.width, height: props.block.height };
    return undefined;
  };

  const ratioStyle = () => {
    const nat = naturalSize();
    if (hasImage() && nat && nat.width > 0 && nat.height > 0) {
      return `${nat.width} / ${nat.height}`;
    }
    return stageAspectRatio(props.block);
  };

  const failureText = () => {
    if (props.block.status === 'interrupted') {
      return i18nT('desktop.execution.imageGenerationWasInterrupted');
    }
    if (imageError() || (props.block.status === 'completed' && !dataUrl())) {
      return i18nT('desktop.execution.generatedImagePreviewIsUnavailable');
    }
    return props.block.error || i18nT('desktop.execution.imageGenerationFailed');
  };

  function openPreview() {
    const att = props.block.attachment;
    if (!att) return;
    if (props.onPreviewAttachment) props.onPreviewAttachment(att);
    else setLocalPreview(true);
  }

  const remote = useRemoteContext();

  function revealInFinder(event: MouseEvent) {
    event.stopPropagation();
    const owner = resolvedOwner();
    const att = props.block.attachment;
    if (!owner || !att) return;
    const action = remote.isRemote() ? 'attachments.export' : 'attachments.reveal';
    void invoke(action, { owner, attachmentId: att.id }).catch(() => {});
  }

  return (
    <>
      <figure
        class={[
          'img-gen-card',
          {
            'is-generating': isGenerating() || isCompletedLoading(),
            'is-ready': hasImage(),
            'is-failed': isFailed(),
          },
        ]}
        data-image-gen-id={props.block.id}
        data-status={props.block.status}
        aria-live={isGenerating() ? 'polite' : undefined}
      >
        <div
          class="img-gen-stage"
          style={{ '--img-gen-ratio': ratioStyle() }}
          aria-busy={isGenerating() || isCompletedLoading() ? 'true' : undefined}
        >
          <Show when={isGenerating() || isCompletedLoading()}>
            <div class="img-gen-placeholder" role="status" aria-label={i18nT('desktop.execution.generatingImage')}>
              <div class="img-gen-dot-grid" aria-hidden="true">
                <For each={MATRIX_DOTS}>
                  {(dot) => (
                    <span
                      class={['img-gen-dot', { 'is-accent': dot.isAccent }]}
                      style={{ 'animation-delay': `${dot.delayMs}ms` }}
                    />
                  )}
                </For>
              </div>
              <div class="img-gen-pill">
                <span class="img-gen-pulse-dot" aria-hidden="true" />
                <span class="img-gen-pill-text">
                  {isCompletedLoading()
                    ? i18nT('desktop.execution.loadingImage')
                    : i18nT('desktop.execution.generatingImage2')}
                </span>
                <Show when={isGenerating() && elapsedSeconds() > 0}>
                  <span class="img-gen-elapsed">{formatElapsed(elapsedSeconds())}</span>
                </Show>
              </div>
            </div>
          </Show>

          <Show when={hasImage()}>
            <button
              type="button"
              class="img-gen-preview-btn"
              aria-label={i18nT('desktop.execution.previewGeneratedImage')}
              onClick={openPreview}
            >
              <img
                class="img-gen-image"
                src={dataUrl()!}
                alt={props.block.prompt || props.block.attachment?.name || i18nT('desktop.execution.generatedImage')}
                onLoad={(e) => {
                  const el = e.currentTarget;
                  if (el.naturalWidth > 0 && el.naturalHeight > 0) {
                    setNaturalSize({ width: el.naturalWidth, height: el.naturalHeight });
                  }
                }}
                onError={() => setImageError(true)}
              />
            </button>
            <div class="img-gen-actions">
              <button
                type="button"
                class="img-gen-action-btn"
                title={i18nT('desktop.execution.previewAnnotate')}
                aria-label={i18nT('desktop.execution.previewAnnotate')}
                onClick={openPreview}
              >
                <Icon name="eye" />
              </button>
              <button
                type="button"
                class="img-gen-action-btn"
                title={remote.isRemote() ? i18nT('desktop.execution.saveToThisMac') : i18nT('desktop.execution.showInFinder')}
                aria-label={
                  remote.isRemote() ? i18nT('desktop.execution.saveToThisMac') : i18nT('desktop.execution.showInFinder')
                }
                onClick={revealInFinder}
              >
                <Icon name={remote.isRemote() ? 'upload' : 'folder'} />
              </button>
            </div>
          </Show>

          <Show when={isFailed()}>
            <div class="img-gen-failure" role="alert">
              <Icon name="help" />
              <span>{failureText()}</span>
            </div>
          </Show>
        </div>

        <Show when={hasImage() && (dimensions() || props.block.attachment?.bytes)}>
          <figcaption class="img-gen-meta">
            <Show when={dimensions()}>
              {(dims) => (
                <span class="img-gen-meta-item">
                  {dims().width} × {dims().height}
                </span>
              )}
            </Show>
            <Show when={props.block.attachment?.bytes}>
              {(bytes) => <span class="img-gen-meta-item">{formatBytes(bytes())}</span>}
            </Show>
          </figcaption>
        </Show>
      </figure>

      <Show when={localPreview() && props.block.attachment}>
        <AttachmentPreviewModal
          owner={resolvedOwner()}
          attachment={props.block.attachment}
          onClose={() => setLocalPreview(false)}
        />
      </Show>
    </>
  );
}
