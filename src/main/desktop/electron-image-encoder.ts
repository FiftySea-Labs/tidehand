import { nativeImage } from 'electron';
import { registerImageEncoder } from '../platform/image-encoder';

/**
 * Registers Electron's `nativeImage`-backed JPEG downscaler for inline model media.
 */
export function registerElectronImageEncoder(): void {
  registerImageEncoder({
    decodeCheck(raw) {
      try {
        const image = nativeImage.createFromBuffer(raw);
        if (image.isEmpty()) return { ok: false };
        const { width, height } = image.getSize();
        if (width <= 0 || height <= 0) return { ok: false };
        return { ok: true, width, height };
      } catch {
        return { ok: false };
      }
    },
    async resizeAndEncode(raw, options) {
      try {
        const image = nativeImage.createFromBuffer(raw);
        if (image.isEmpty()) return null;
        const { width, height } = image.getSize();
        if (width <= 0 || height <= 0) return null;
        const longEdge = Math.max(width, height);
        const resized =
          longEdge > options.maxLongEdgePx
            ? width >= height
              ? image.resize({ width: options.maxLongEdgePx, quality: 'good' })
              : image.resize({ height: options.maxLongEdgePx, quality: 'good' })
            : image;
        const quality = Math.max(20, Math.min(95, Math.round(options.quality)));
        const bytes = resized.toJPEG(quality);
        if (!bytes || bytes.length === 0) return null;
        return { bytes, mimeType: 'image/jpeg' };
      } catch {
        return null;
      }
    },
  });
}
