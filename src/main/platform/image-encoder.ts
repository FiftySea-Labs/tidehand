export interface ImageEncodeOptions {
  readonly maxLongEdgePx: number;
  readonly quality: number;
}

export interface EncodedImageOutput {
  readonly bytes: Buffer;
  readonly mimeType: 'image/jpeg';
}

export interface ImageEncoderAdapter {
  resizeAndEncode(raw: Buffer, options: ImageEncodeOptions): Promise<EncodedImageOutput | null>;
}

interface ElectronNativeImageLike {
  createFromBuffer(buffer: Buffer): {
    isEmpty(): boolean;
    getSize(): { width: number; height: number };
    resize(options: { width?: number; height?: number; quality?: 'good' | 'better' | 'best' }): {
      toJPEG(quality: number): Buffer;
    };
    toJPEG(quality: number): Buffer;
  };
}

let registeredEncoder: ImageEncoderAdapter | null = null;
let electronImageLoader: Promise<ElectronNativeImageLike | null> | undefined;

async function loadElectronNativeImage(): Promise<ElectronNativeImageLike | null> {
  if (!process.versions.electron) return null;
  if (!electronImageLoader) {
    electronImageLoader = import('electron')
      .then((mod) => {
        const candidate = (mod as unknown as { nativeImage?: ElectronNativeImageLike }).nativeImage;
        return candidate && typeof candidate.createFromBuffer === 'function' ? candidate : null;
      })
      .catch(() => null);
  }
  return electronImageLoader;
}

const defaultElectronEncoder: ImageEncoderAdapter = {
  async resizeAndEncode(raw, options) {
    const nativeImage = await loadElectronNativeImage();
    if (!nativeImage) return null;
    try {
      const image = nativeImage.createFromBuffer(raw);
      if (image.isEmpty()) return null;
      const { width, height } = image.getSize();
      if (width <= 0 || height <= 0) return null;
      const longEdge = Math.max(width, height);
      const target =
        longEdge > options.maxLongEdgePx
          ? width >= height
            ? image.resize({ width: options.maxLongEdgePx, quality: 'better' })
            : image.resize({ height: options.maxLongEdgePx, quality: 'better' })
          : image;
      const encoded = target.toJPEG(Math.max(40, Math.min(95, Math.round(options.quality))));
      if (!encoded || encoded.byteLength === 0) return null;
      return { bytes: Buffer.from(encoded), mimeType: 'image/jpeg' };
    } catch {
      return null;
    }
  },
};

/**
 * Registers a custom image encoder (e.g. deterministic test stub or Electron main override).
 * Passing `null` restores the default lazy Electron `nativeImage` encoder.
 */
export function registerImageEncoder(adapter: ImageEncoderAdapter | null): void {
  registeredEncoder = adapter;
}

export function getActiveImageEncoder(): ImageEncoderAdapter {
  return registeredEncoder ?? defaultElectronEncoder;
}
