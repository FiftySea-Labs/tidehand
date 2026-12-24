import { createSignal } from 'solid-js';
import { isSubImageCrop, sanitizeCropRegion, type ImageCropRegion } from '../../../shared/image-annotation';

const [cropsByAttachment, setCropsByAttachment] = createSignal<Record<string, ImageCropRegion>>({});

/**
 * Stores or clears the optional "Send annotated region only" crop region for a staged draft attachment.
 */
export function setDraftCropRegion(attachmentId: string, cropRegion: ImageCropRegion | undefined): void {
  const safe = sanitizeCropRegion(cropRegion);
  setCropsByAttachment((prev) => {
    const next = { ...prev };
    if (safe && isSubImageCrop(safe)) {
      next[attachmentId] = safe;
    } else {
      delete next[attachmentId];
    }
    return next;
  });
}

export function getDraftCropRegion(attachmentId: string): ImageCropRegion | undefined {
  return cropsByAttachment()[attachmentId];
}

export function getAllDraftCropRegions(): Record<string, ImageCropRegion> {
  return cropsByAttachment();
}

export function clearDraftCropRegion(attachmentId: string): void {
  setCropsByAttachment((prev) => {
    if (!(attachmentId in prev)) return prev;
    const next = { ...prev };
    delete next[attachmentId];
    return next;
  });
}

export function clearDraftCropRegions(attachmentIds: readonly string[]): void {
  if (!attachmentIds.length) return;
  setCropsByAttachment((prev) => {
    let changed = false;
    const next = { ...prev };
    for (const id of attachmentIds) {
      if (id in next) {
        delete next[id];
        changed = true;
      }
    }
    return changed ? next : prev;
  });
}
