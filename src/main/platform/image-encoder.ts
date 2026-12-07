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
