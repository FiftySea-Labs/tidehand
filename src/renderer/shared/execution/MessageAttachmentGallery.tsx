import { getFileVisualKind } from '@tidehand/composer-kit';
import { createMemo, createSignal, For, Show } from 'solid-js';
import type { AttachmentMeta, ObjectRef } from '../../../shared/host';
import { usePreferences } from '../../i18n/preferences';
import { fileVisualToDesktopIcon } from '../icons/web-brand-icons';
import { Icon } from '../../ui/icons';
import { createKeyedEffect } from '../../ui/reactivity';
import { formatBytes } from './AttachmentPreviewModal';
import { useAttachmentPreviewSrc } from './attachment-preview-url';

function isImageAttachmentMeta(att: AttachmentMeta): boolean {
  if (att.kind === 'image') return true;
  if (att.mimeType?.toLowerCase().startsWith('image/')) return true;
  return /\.(png|jpe?g|gif|webp|avif|svg)$/i.test(att.name ?? '');
}

function clampedAspectRatio(att: AttachmentMeta): string | undefined {
  if (!att.width || !att.height || att.width <= 0 || att.height <= 0) return undefined;
  const ratio = Math.max(0.6, Math.min(2.4, att.width / att.height));
  return `${ratio.toFixed(3)}`;
}

function InlineAttachmentImageTile(props: {
  owner: ObjectRef;
  attachment: AttachmentMeta;
  single: boolean;
  compact?: boolean;
  onPreview: (attachment: AttachmentMeta) => void;
}) {
  const { t } = usePreferences();
  const [decodeFailed, setDecodeFailed] = createSignal(false);
  const [imgLoaded, setImgLoaded] = createSignal(false);

  const preview = useAttachmentPreviewSrc({
    owner: () => props.owner,
    attachmentId: () => props.attachment.id,
    variant: () => 'preview',
    maxEdge: () => (props.single ? 1024 : 512),
  });

  createKeyedEffect(
    () => props.attachment.id,
    () => {
      setDecodeFailed(false);
    },
  );

  const imageSrc = () => preview.src();
  const isError = () => decodeFailed() || Boolean(preview.error()) || (!preview.loading() && !imageSrc());
  const aspectRatio = () => (props.single ? clampedAspectRatio(props.attachment) : undefined);
  const metaLabel = () => {
    const dims =
      props.attachment.width && props.attachment.height
        ? `${props.attachment.width}×${props.attachment.height}`
        : undefined;
    return [dims, formatBytes(props.attachment.bytes)].filter(Boolean).join(' · ');
  };

  function handleRetry(e: MouseEvent) {
    e.stopPropagation();
    setDecodeFailed(false);
    preview.refresh();
  }

  return (
    <figure
      class={[
        'msg-img-tile',
        {
          'is-single': props.single,
          'is-compact': Boolean(props.compact),
          'is-error': isError(),
        },
      ]}
    >
      <Show
        when={!isError()}
        fallback={
          <div class="msg-img-error-card" role="alert">
            <Icon name="alertCircle" size="sm" />
            <div class="msg-img-error-copy">
              <strong title={props.attachment.name}>{props.attachment.name}</strong>
              <span class="muted">{t('common.media.imageDecodeFailed')}</span>
            </div>
            <div class="msg-img-error-actions">
              <button type="button" class="md-code-copy" onClick={handleRetry}>
                <span>{t('common.action.retry')}</span>
              </button>
              <button type="button" class="md-code-copy" onClick={() => props.onPreview(props.attachment)}>
                <span>{t('common.action.preview')}</span>
              </button>
            </div>
          </div>
        }
      >
        <button
          type="button"
          class="msg-img-frame"
          style={aspectRatio() ? { 'aspect-ratio': aspectRatio() } : undefined}
          title={props.attachment.caption || props.attachment.name}
          onClick={() => props.onPreview(props.attachment)}
        >
          <Show
            when={imageSrc()}
            fallback={
              <div class="msg-img-skeleton" aria-label={t('common.media.loadingImage')}>
                <Icon name="image" size="md" />
              </div>
            }
          >
            {(src) => (
              <img
                ref={(el) => {
                  if (el.complete && el.naturalWidth > 0) setImgLoaded(true);
                }}
                src={src()}
                alt={props.attachment.caption || props.attachment.name}
                class={['msg-img-el', { 'is-loaded': imgLoaded() }]}
                loading="lazy"
                decoding="async"
                onLoad={() => setImgLoaded(true)}
                onError={() => {
                  if (!preview.handleDecodeError()) {
                    setDecodeFailed(true);
                  }
                }}
              />
            )}
          </Show>
        </button>
      </Show>
      <Show when={props.single && !props.compact && !isError()}>
        <figcaption class="msg-img-caption">
          <span class="msg-img-caption-title">{props.attachment.caption || props.attachment.name}</span>
          <span class="msg-img-caption-meta">{metaLabel()}</span>
        </figcaption>
      </Show>
    </figure>
  );
}

/**
 * Renders message/run attachments using TideHand's calm L2 surface grammar:
 * image attachments render inline as aspect-preserving single frames or multi-image grids
 * with graceful decode-error fallbacks; non-image attachments render as compact file chips.
 */
export function MessageAttachmentGallery(props: {
  attachments: readonly AttachmentMeta[];
  owner?: ObjectRef;
  botId?: string;
  compact?: boolean;
  onPreviewAttachment: (attachment: AttachmentMeta) => void;
}) {
  const images = createMemo(() => props.attachments.filter(isImageAttachmentMeta));
  const files = createMemo(() => props.attachments.filter((att) => !isImageAttachmentMeta(att)));

  function resolveOwnerFor(att: AttachmentMeta): ObjectRef | undefined {
    if (att.owner) return att.owner;
    if (props.owner) return props.owner;
    if (att.botId) return { kind: 'bot', id: att.botId };
    if (props.botId) return { kind: 'bot', id: props.botId };
    return undefined;
  }

  return (
    <Show when={props.attachments.length > 0}>
      <div class={['msg-attachment-gallery', { 'is-compact': Boolean(props.compact) }]}>
        <Show when={images().length > 0}>
          <div class={['msg-img-grid', { 'is-single': images().length === 1, 'is-compact': Boolean(props.compact) }]}>
            <For each={images()}>
              {(att) => {
                const owner = resolveOwnerFor(att);
                return (
                  <Show
                    when={owner}
                    fallback={
                      <button type="button" class="attachment-chip" onClick={() => props.onPreviewAttachment(att)}>
                        <Icon name="image" size="sm" />
                        <span class="attachment-chip-name">{att.name}</span>
                        <small class="muted">{formatBytes(att.bytes)}</small>
                      </button>
                    }
                  >
                    {(resolved) => (
                      <InlineAttachmentImageTile
                        owner={resolved()}
                        attachment={att}
                        single={images().length === 1}
                        compact={props.compact}
                        onPreview={props.onPreviewAttachment}
                      />
                    )}
                  </Show>
                );
              }}
            </For>
          </div>
        </Show>
        <Show when={files().length > 0}>
          <div class="message-attachments">
            <For each={files()}>
              {(att) => (
                <button type="button" class="attachment-chip" onClick={() => props.onPreviewAttachment(att)}>
                  <Icon
                    name={fileVisualToDesktopIcon(getFileVisualKind({ name: att.name, mimeType: att.mimeType }))}
                    size="sm"
                  />
                  <span class="attachment-chip-name">{att.name}</span>
                  <small class="muted">{formatBytes(att.bytes)}</small>
                </button>
              )}
            </For>
          </div>
        </Show>
      </div>
    </Show>
  );
}
