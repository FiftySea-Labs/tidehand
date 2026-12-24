import {
  isSubImageCrop,
  summarizeAnnotationRegions,
  type ImageAnnotationItem,
  type ImageCropRegion,
} from '../../../shared/image-annotation';
import type { AttachmentMeta } from '../../features/bots/live-types';
import { annotatedFileName, burnAnnotationsToPng } from './annotation-burn-in';
import { clearDraftCropRegions, getDraftCropRegion } from './annotation-crop-store';

export type HostInvoker = <T = unknown>(action: string, input?: Record<string, unknown>) => Promise<T>;

/**
 * Atomically burns vector annotations and/or regional crops into natural-resolution PNG copies
 * before sending. Enforces `burnFailure: 'abort'`: if any annotated or cropped image fails to
 * burn or stage, throws immediately so the message is NOT sent and all user draft/strokes stay intact.
 */
export async function resolveAttachmentsWithBurnIn(params: {
  botId: string;
  attachmentIds: string[];
  annotationsByAttachmentId: Record<string, ImageAnnotationItem[]>;
  cropRegionsByAttachmentId?: Record<string, ImageCropRegion | undefined>;
  invoke: HostInvoker;
  burn?: typeof burnAnnotationsToPng;
}): Promise<string[]> {
  const {
    botId,
    attachmentIds,
    annotationsByAttachmentId,
    cropRegionsByAttachmentId,
    invoke,
    burn = burnAnnotationsToPng,
  } = params;
  const resolveCrop = (id: string): ImageCropRegion | undefined => {
    const candidate = cropRegionsByAttachmentId ? cropRegionsByAttachmentId[id] : getDraftCropRegion(id);
    return isSubImageCrop(candidate) ? candidate : undefined;
  };
  const needsBurn = attachmentIds.some(
    (id) => (annotationsByAttachmentId[id]?.length ?? 0) > 0 || Boolean(resolveCrop(id)),
  );
  if (!needsBurn) return attachmentIds;

  const resolved: string[] = [];
  const burnedSourceIds: string[] = [];
  for (const attId of attachmentIds) {
    const marks = annotationsByAttachmentId[attId] ?? [];
    const cropRegion = resolveCrop(attId);
    if (!marks.length && !cropRegion) {
      resolved.push(attId);
      continue;
    }
    const payload = await invoke<{ meta: AttachmentMeta; dataUrl?: string }>('attachments.read', {
      botId,
      attachmentId: attId,
    });
    if (!payload.dataUrl) throw new Error('BURN_IN_SOURCE_UNAVAILABLE');
    const burned = await burn(payload.dataUrl, marks, { ...(cropRegion ? { cropRegion } : {}) });
    const summary = summarizeAnnotationRegions(marks, {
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
      botId,
      name: annotatedFileName(payload.meta.name),
      mimeType: 'image/png',
      base64: burned.base64,
      annotationSummary: summary,
      originalAttachmentId: attId,
    });
    resolved.push(staged.id);
    burnedSourceIds.push(attId);
  }
  clearDraftCropRegions(burnedSourceIds);
  return resolved;
}
