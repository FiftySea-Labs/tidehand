import { getUploadFullQualityEnabled } from './uploadImagePreferences';
import { planUploadImageResize } from './uploadImageResize';
import { MOBILE_MAX_UPLOAD_BYTES } from './transferClient';

export const MOBILE_UPLOAD_JPEG_QUALITY = 0.8;
export const MOBILE_UPLOAD_HEIC_JPEG_QUALITY = 0.85;
export const MOBILE_UPLOAD_SKIP_BYTES = 400 * 1024;
export const MOBILE_PREPROCESS_MAX_SOURCE_BYTES = 30 * 1024 * 1024;

const HEIC_MIMES = new Set(['image/heic', 'image/heif', 'image/heic-sequence', 'image/heif-sequence']);
const SKIP_MIMES = new Set(['image/gif', 'image/svg+xml', 'image/avif']);

export type MobileImageResizeTarget = { width: number } | { height: number };

export interface MobileImagePreprocessInput {
  uri: string;
  name: string;
  mimeType?: string;
  size?: number | null;
  width?: number | null;
  height?: number | null;
  skipUploadPreprocess?: boolean;
}

export interface MobileImagePreprocessOutput {
  uri: string;
  name: string;
  mimeType: string;
  size?: number;
  /** True when `uri` is a newly generated temporary file that should be deleted after reading bytes. */
  isTempOutput: boolean;
}

export interface MobileImagePreprocessPlan {
  resize: MobileImageResizeTarget | null;
  format: 'jpeg' | 'png';
  compress: number;
  /** Mandatory format conversion (e.g. HEIC -> JPEG) kept even if byte size is similar (within 50 MiB cap). */
  mandatoryTranscode?: boolean;
}

export type MobileImageManipulateRunner = (
  uri: string,
  plan: MobileImagePreprocessPlan,
) => Promise<{ uri: string; width?: number; height?: number }>;

export interface MobileImagePreprocessDeps {
  fullQuality?: boolean;
  run?: MobileImageManipulateRunner;
  statSize?: (uri: string) => Promise<number | null>;
  probeDimensions?: (uri: string) => Promise<{ width: number; height: number } | null>;
  deleteTemp?: (uri: string) => Promise<void>;
}

let cachedManipulatorAvailable: boolean | null = null;

/**
 * Checks whether `expo-image-manipulator` is linked in the current native binary.
 * Returns `false` gracefully on older OTA binaries so callers fall back without throwing.
 */
export async function isImageManipulatorAvailable(): Promise<boolean> {
  if (cachedManipulatorAvailable !== null) return cachedManipulatorAvailable;
  try {
    const mod = await import('expo-image-manipulator');
    cachedManipulatorAvailable = Boolean(
      mod?.ImageManipulator && typeof mod.ImageManipulator.manipulate === 'function',
    );
  } catch {
    cachedManipulatorAvailable = false;
  }
  return cachedManipulatorAvailable;
}

/** Test-only cache reset helper. */
export function resetImageManipulatorProbeForTests(): void {
  cachedManipulatorAvailable = null;
}

function normalizeMime(mimeType?: string, name?: string): string {
  const cleaned = (mimeType ?? '').trim().toLowerCase().split(';')[0]?.trim() ?? '';
  if (cleaned.startsWith('image/')) return cleaned;
  const lower = (name ?? '').trim().toLowerCase();
  if (lower.endsWith('.heic') || lower.endsWith('.heif')) return 'image/heic';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  if (lower.endsWith('.avif')) return 'image/avif';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  return cleaned;
}

export function planMobileImageLongEdgeResize(
  width?: number | null,
  height?: number | null,
): MobileImageResizeTarget | null {
  const target = planUploadImageResize(width, height);
  if (!target) return null;
  return target.width >= target.height ? { width: target.longEdge } : { height: target.longEdge };
}

export function renameForMobileImagePreprocess(name: string, format: 'jpeg' | 'png'): string {
  const targetExt = format === 'png' ? 'png' : 'jpg';
  const dotIdx = name.lastIndexOf('.');
  const base = dotIdx > 0 ? name.slice(0, dotIdx) : name;
  return `${base}.${targetExt}`;
}

export function planMobileImageUploadPreprocess(
  input: Pick<MobileImagePreprocessInput, 'name' | 'mimeType' | 'size' | 'width' | 'height' | 'skipUploadPreprocess'>,
  options?: { fullQuality?: boolean },
): MobileImagePreprocessPlan | null {
  if (options?.fullQuality || input.skipUploadPreprocess) return null;
  const mime = normalizeMime(input.mimeType, input.name);
  if (!mime.startsWith('image/') || SKIP_MIMES.has(mime)) return null;

  // Fail-closed when size is unreadable or exceeds the 30 MiB native decode memory guard.
  const size = typeof input.size === 'number' && Number.isFinite(input.size) ? input.size : 0;
  if (size <= 0 || size > MOBILE_PREPROCESS_MAX_SOURCE_BYTES) return null;

  const resize = planMobileImageLongEdgeResize(input.width, input.height);
  const needsResize = resize !== null;

  if (HEIC_MIMES.has(mime)) {
    return {
      resize,
      format: 'jpeg',
      compress: MOBILE_UPLOAD_HEIC_JPEG_QUALITY,
      mandatoryTranscode: true,
    };
  }

  // Keep PNG and WebP sharp for UI/code screenshots: resize only when oversized, never force lossy JPEG.
  if (mime === 'image/png' || mime === 'image/webp') {
    if (!needsResize) return null;
    return {
      resize,
      format: 'png',
      compress: 1,
    };
  }

  const isBig = size > MOBILE_UPLOAD_SKIP_BYTES;
  if (!needsResize && !isBig) return null;
  return {
    resize,
    format: 'jpeg',
    compress: MOBILE_UPLOAD_JPEG_QUALITY,
  };
}

async function statSizeNative(uri: string): Promise<number | null> {
  try {
    const FileSystem = await import('expo-file-system');
    const info = await FileSystem.getInfoAsync(uri);
    if (!info.exists || info.isDirectory || !('size' in info) || typeof info.size !== 'number') {
      return null;
    }
    return info.size;
  } catch {
    return null;
  }
}

async function deleteTempNative(uri: string): Promise<void> {
  if (!uri.startsWith('file://')) return;
  try {
    const FileSystem = await import('expo-file-system');
    await FileSystem.deleteAsync(uri, { idempotent: true });
  } catch {
    // Best-effort cleanup.
  }
}

async function probeDimensionsNative(uri: string): Promise<{ width: number; height: number } | null> {
  // Prefer React Native Image.getSize (reads image header metadata without full-res bitmap decode).
  // Use CommonJS `require('react-native')` rather than `await import('react-native')`: Metro compiles
  // dynamic `import()` to `metroImportAll`, which eagerly evaluates removed lazy getters on
  // `react-native` (notably `PushNotificationIOS` -> `new NativeEventEmitter(null)` fatal SIGABRT
  // under React Native New Architecture).
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const rn = require('react-native') as {
      Image?: { getSize?: (u: string, ok: (w: number, h: number) => void, err?: (e: unknown) => void) => void };
    };
    if (typeof rn.Image?.getSize === 'function') {
      const dims = await new Promise<{ width: number; height: number } | null>((resolve) => {
        rn.Image!.getSize!(
          uri,
          (width, height) => resolve(width > 0 && height > 0 ? { width, height } : null),
          () => resolve(null),
        );
      });
      if (dims) return dims;
    }
  } catch {
    // Fall back to ImageManipulator dimension probe below.
  }

  try {
    const { ImageManipulator } = await import('expo-image-manipulator');
    const context = ImageManipulator.manipulate(uri);
    try {
      const rendered = await context.renderAsync();
      try {
        if (rendered.width > 0 && rendered.height > 0) {
          return { width: rendered.width, height: rendered.height };
        }
        return null;
      } finally {
        rendered.release();
      }
    } finally {
      context.release();
    }
  } catch {
    return null;
  }
}

async function runManipulateNative(
  uri: string,
  plan: MobileImagePreprocessPlan,
): Promise<{ uri: string; width?: number; height?: number }> {
  const { ImageManipulator, SaveFormat } = await import('expo-image-manipulator');
  const context = ImageManipulator.manipulate(uri);
  try {
    if (plan.resize) {
      context.resize(plan.resize);
    }
    const rendered = await context.renderAsync();
    try {
      const saved = await rendered.saveAsync({
        compress: plan.compress,
        format: plan.format === 'png' ? SaveFormat.PNG : SaveFormat.JPEG,
      });
      return { uri: saved.uri, width: rendered.width, height: rendered.height };
    } finally {
      rendered.release();
    }
  } finally {
    context.release();
  }
}

export async function cleanupPreprocessedTempUri(uri?: string | null): Promise<void> {
  if (!uri) return;
  await deleteTempNative(uri);
}

/**
 * Preprocesses a mobile image asset before chunked E2EE upload:
 * - Honors the user's "Send original photos" (`fullQuality`) setting;
 * - Bounds dimensions via `planUploadImageResize` (2048px long edge, 800px short-edge floor for scrolling screenshots);
 * - Preserves PNG sharpness when resizing screenshots, transcodes HEIC to JPEG, and skips GIF/SVG/AVIF;
 * - Keeps the processed file strictly when it shrinks bytes (or on mandatory HEIC->JPEG within 50 MiB);
 * - Releases native handles and cleans up discarded temporary files deterministically.
 */
export async function preprocessMobileImageForUpload(
  input: MobileImagePreprocessInput,
  deps: MobileImagePreprocessDeps = {},
): Promise<MobileImagePreprocessOutput> {
  const fallbackMime = normalizeMime(input.mimeType, input.name) || input.mimeType || 'application/octet-stream';
  const original: MobileImagePreprocessOutput = {
    uri: input.uri,
    name: input.name,
    mimeType: fallbackMime,
    ...(typeof input.size === 'number' && input.size > 0 ? { size: input.size } : {}),
    isTempOutput: false,
  };

  const fullQuality = deps.fullQuality ?? getUploadFullQualityEnabled();
  if (fullQuality || input.skipUploadPreprocess) return original;
  if (!fallbackMime.startsWith('image/') || SKIP_MIMES.has(fallbackMime)) return original;

  if (!deps.run && !(await isImageManipulatorAvailable())) {
    return original;
  }

  const statSize = deps.statSize ?? statSizeNative;
  const sourceSize =
    typeof input.size === 'number' && Number.isFinite(input.size) && input.size > 0
      ? input.size
      : await statSize(input.uri);
  if (!sourceSize || sourceSize <= 0 || sourceSize > MOBILE_PREPROCESS_MAX_SOURCE_BYTES) {
    return original;
  }

  let width = input.width;
  let height = input.height;
  if (
    (!width || !height) &&
    (fallbackMime === 'image/png' ||
      fallbackMime === 'image/webp' ||
      sourceSize > MOBILE_UPLOAD_SKIP_BYTES ||
      HEIC_MIMES.has(fallbackMime))
  ) {
    const probe = deps.probeDimensions ?? probeDimensionsNative;
    const dims = await probe(input.uri).catch(() => null);
    if (dims) {
      width = dims.width;
      height = dims.height;
    }
  }

  const plan = planMobileImageUploadPreprocess(
    {
      name: input.name,
      mimeType: fallbackMime,
      size: sourceSize,
      width,
      height,
      skipUploadPreprocess: input.skipUploadPreprocess,
    },
    { fullQuality },
  );
  if (!plan) return original;

  const deleteTemp = deps.deleteTemp ?? deleteTempNative;
  let generatedUri: string | undefined;
  try {
    const run = deps.run ?? runManipulateNative;
    const result = await run(input.uri, plan);
    generatedUri = result.uri;
    const outSize = await statSize(result.uri);
    const acceptable =
      outSize !== null &&
      outSize > 0 &&
      (plan.mandatoryTranscode ? outSize <= MOBILE_MAX_UPLOAD_BYTES : outSize < sourceSize);
    if (acceptable) {
      return {
        uri: result.uri,
        name: renameForMobileImagePreprocess(input.name, plan.format),
        mimeType: plan.format === 'png' ? 'image/png' : 'image/jpeg',
        size: outSize,
        isTempOutput: result.uri !== input.uri,
      };
    }
  } catch {
    // Fail open to original file bytes.
  }

  if (generatedUri && generatedUri !== input.uri) {
    await deleteTemp(generatedUri);
  }
  return original;
}
