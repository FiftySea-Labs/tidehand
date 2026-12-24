import { getFileVisualKind, type TrayContextRef } from '@tidehand/composer-kit';
import { For, Show } from 'solid-js';
import type { ImageAnnotationItem } from '../../../../shared/image-annotation';
import { usePreferences } from '../../../i18n/preferences';
import { getDraftCropRegion } from '../../../shared/execution/annotation-crop-store';
import { formatBytes } from '../../../shared/execution/AttachmentPreviewModal';
import { fileVisualToDesktopIcon } from '../../../shared/icons/web-brand-icons';
import { Icon } from '../../../ui/icons';
import type { AttachmentMeta } from '../live-types';
import type { CollapsedPaste } from './ComposerHelpAndPasteModals';

/**
 * Staged context tray chips (skills/files), uploaded attachments (with inline `@` reference button
 * and image annotation trigger), and collapsed long-paste chips rendered above the Desktop editor.
 */
export function ComposerAttachmentsStrip(props: {
  trayContextRefs: readonly TrayContextRef[];
  stagedAttachments: readonly AttachmentMeta[];
  stagedAnnotations?: Record<string, ImageAnnotationItem[]>;
  pastes: readonly CollapsedPaste[];
  disabled?: boolean;
  onRemoveTrayRef: (kind: TrayContextRef['kind'], id: string) => void;
  onPreviewAttachment: (att: AttachmentMeta) => void;
  onInsertAttachmentRef: (att: AttachmentMeta) => void;
  onAnnotateAttachment?: (att: AttachmentMeta) => void;
  onRemoveAttachment: (attId: string) => void;
  onEditPaste: (paste: CollapsedPaste) => void;
  onRemovePaste: (pasteId: string) => void;
}) {
  const { t } = usePreferences();

  return (
    <Show when={props.stagedAttachments.length > 0 || props.pastes.length > 0 || props.trayContextRefs.length > 0}>
      <div class="composer-attachments-strip">
        <For each={props.trayContextRefs}>
          {(refItem) => (
            <div
              class="staged-chip ctx-tray-chip"
              data-context-kind={refItem.kind}
              title={refItem.subtitle ?? refItem.id}
            >
              <span class="staged-chip-main">
                <Icon name={refItem.kind === 'dir' ? 'folder' : refItem.kind === 'skill' ? 'sparkles' : 'file'} />
                <span>{refItem.label}</span>
                <Show when={refItem.subtitle && refItem.subtitle !== refItem.label}>
                  <small class="ctx-tray-sub">{refItem.subtitle}</small>
                </Show>
              </span>
              <button
                type="button"
                class="staged-chip-remove"
                aria-label={t('common.action.remove')}
                onClick={() => props.onRemoveTrayRef(refItem.kind, refItem.id)}
              >
                <Icon name="close" />
              </button>
            </div>
          )}
        </For>
        <For each={props.stagedAttachments}>
          {(att) => {
            const markCount = () =>
              (props.stagedAnnotations?.[att.id]?.length ?? 0) || (att.annotationSummary?.count ?? 0);
            const hasCrop = () => Boolean(getDraftCropRegion(att.id) || att.annotationSummary?.cropRegion);
            return (
              <div class={['staged-chip', { 'is-annotated': markCount() > 0 || hasCrop() }]}>
                <button type="button" class="staged-chip-main" onClick={() => props.onPreviewAttachment(att)}>
                  <Icon
                    name={
                      att.kind === 'image'
                        ? 'image'
                        : fileVisualToDesktopIcon(getFileVisualKind({ name: att.name, mimeType: att.mimeType }))
                    }
                    size="sm"
                  />
                  <span>{att.name}</span>
                  <Show when={markCount() > 0}>
                    <span class="staged-chip-annotated">{t('desktop.bots.marks', { p0: markCount() })}</span>
                  </Show>
                  <Show when={hasCrop()}>
                    <span class="staged-chip-annotated">{t('desktop.execution.croppedBadge')}</span>
                  </Show>
                  <small class="muted">{formatBytes(att.bytes)}</small>
                </button>
                <button
                  type="button"
                  class="staged-chip-ref"
                  disabled={props.disabled}
                  title={t('common.composer.mention.insertRef')}
                  aria-label={t('common.composer.mention.insertRef')}
                  onMouseDown={(e) => {
                    // Keep focus and caret position inside the rich composer when clicking.
                    e.preventDefault();
                  }}
                  onClick={() => props.onInsertAttachmentRef(att)}
                >
                  @
                </button>
                <Show when={att.kind === 'image' && props.onAnnotateAttachment}>
                  <button
                    type="button"
                    class="staged-chip-annotate"
                    title={t('desktop.bots.annotateImage')}
                    aria-label={t('desktop.bots.annotateImage')}
                    onClick={() => props.onAnnotateAttachment?.(att)}
                  >
                    <Icon name="edit" />
                  </button>
                </Show>
                <button
                  type="button"
                  class="staged-chip-remove"
                  aria-label={t('common.action.remove')}
                  onClick={() => props.onRemoveAttachment(att.id)}
                >
                  <Icon name="close" />
                </button>
              </div>
            );
          }}
        </For>
        <For each={props.pastes}>
          {(paste) => (
            <div class="staged-chip">
              <button type="button" class="staged-chip-main" onClick={() => props.onEditPaste(paste)}>
                <Icon name="file" />
                <span>{t('desktop.bots.pastedTextLines', { lines: paste.lines })}</span>
              </button>
              <button
                type="button"
                class="staged-chip-remove"
                aria-label={t('common.action.remove')}
                onClick={() => props.onRemovePaste(paste.id)}
              >
                <Icon name="close" />
              </button>
            </div>
          )}
        </For>
      </div>
    </Show>
  );
}
