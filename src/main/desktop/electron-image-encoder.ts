import { nativeImage } from 'electron';
import { registerImageEncoder } from '../platform/image-encoder';

function hasTransparentPixels(bitmap: Buffer): boolean {
  for (let i = 3; i < bitmap.length; i += 4) {
    if ((bitmap[i] ?? 255) < 255) return true;
  }
  return false;
}

/**
 * Registers Electron's `nativeImage`-backed image encoder for inline model media
 * and on-demand remote attachment previews.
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
    async encodePreview(raw, options) {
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
        const outSize = resized.getSize();
        if (options.preserveAlphaPng && hasTransparentPixels(resized.toBitmap())) {
          const pngBytes = resized.toPNG();
          if (!pngBytes || pngBytes.length === 0) return null;
          return {
            bytes: pngBytes,
            mimeType: 'image/png',
            width: outSize.width,
            height: outSize.height,
          };
        }
        const quality = Math.max(20, Math.min(95, Math.round(options.quality)));
        const jpegBytes = resized.toJPEG(quality);
        if (!jpegBytes || jpegBytes.length === 0) return null;
        return {
          bytes: jpegBytes,
          mimeType: 'image/jpeg',
          width: outSize.width,
          height: outSize.height,
        };
      } catch {
        return null;
      }
    },
  });
}
