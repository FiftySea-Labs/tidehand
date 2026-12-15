export interface ImageEncodeOptions {
  readonly maxLongEdgePx: number;
  readonly quality: number;
}

export interface ImagePreviewEncodeOptions extends ImageEncodeOptions {
  /** Preserve transparency as PNG when the resized image contains non-opaque pixels. */
  readonly preserveAlphaPng?: boolean;
}

export interface EncodedImageOutput {
  readonly bytes: Buffer;
  readonly mimeType: 'image/jpeg';
}

export interface EncodedPreviewImageOutput {
  readonly bytes: Buffer;
  readonly mimeType: 'image/jpeg' | 'image/png';
  readonly width?: number;
  readonly height?: number;
}

export interface ImageDecodeCheckResult {
  readonly ok: boolean;
  readonly width?: number;
  readonly height?: number;
}

export interface ImageEncoderAdapter {
  resizeAndEncode(raw: Buffer, options: ImageEncodeOptions): Promise<EncodedImageOutput | null>;
  encodePreview?(raw: Buffer, options: ImagePreviewEncodeOptions): Promise<EncodedPreviewImageOutput | null>;
  decodeCheck?(raw: Buffer): ImageDecodeCheckResult;
}

const headlessNoopEncoder: ImageEncoderAdapter = {
  async resizeAndEncode() {
    return null;
  },
};

let registeredEncoder: ImageEncoderAdapter | null = null;

/**
 * Registers the active platform image encoder (wired to Electron `nativeImage` by the
 * Desktop main entry, or left as a graceful no-op in headless server builds).
 */
export function registerImageEncoder(adapter: ImageEncoderAdapter | null): void {
  registeredEncoder = adapter;
}

export function getActiveImageEncoder(): ImageEncoderAdapter {
  return registeredEncoder ?? headlessNoopEncoder;
}
