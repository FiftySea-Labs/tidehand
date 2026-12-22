export type DocScannerOutputFormat = 'images' | 'pdf';
export type DocScannerEngine = 'visionkit' | 'mlkit' | 'camera_fallback';

export interface DocScannerOptions {
  /** Maximum pages to scan in a single session (clamped 1..50, default 24). */
  maxPages?: number;
  /** Whether to return individual JPEG pages or also merge them into a PDF. */
  outputFormat?: DocScannerOutputFormat;
}

export interface ScannedDocumentPage {
  uri: string;
  width: number;
  height: number;
  name?: string;
  mimeType?: string;
  size?: number;
}

export interface DocScannerResult {
  cancelled: boolean;
  pages: ScannedDocumentPage[];
  pdfUri?: string;
  engine: DocScannerEngine;
}

export interface NativeScanRawResult {
  cancelled?: boolean;
  unsupported?: boolean;
  fallbackRequired?: boolean;
  pages?: Array<{
    uri?: string;
    width?: number;
    height?: number;
    name?: string;
    mimeType?: string;
    size?: number;
  }>;
  pdfUri?: string;
  engine?: string;
}

export interface NativeDocScannerModuleShape {
  isSupported?: () => boolean;
  scanDocument?: (options?: {
    maxPages?: number;
    outputFormat?: DocScannerOutputFormat;
  }) => Promise<NativeScanRawResult>;
  cleanupScanCache?: () => Promise<boolean>;
}

export interface CameraFallbackAsset {
  uri: string;
  name: string;
  mimeType: string;
  width?: number;
  height?: number;
  fileSize?: number;
}

export interface ScanDocumentDeps {
  nativeModule?: NativeDocScannerModuleShape | null;
  fallbackCamera?: () => Promise<CameraFallbackAsset | null>;
}

let cachedNativeModule: NativeDocScannerModuleShape | null | undefined;

function isReactNativeRuntime(): boolean {
  return typeof navigator !== 'undefined' && (navigator as { product?: string }).product === 'ReactNative';
}

function getNativeModule(): NativeDocScannerModuleShape | null {
  if (cachedNativeModule !== undefined) return cachedNativeModule;
  if (!isReactNativeRuntime()) {
    cachedNativeModule = null;
    return null;
  }
  try {
    // Lazy require keeps Node unit tests and older native shells crash-free.
    const { requireOptionalNativeModule } = require('expo-modules-core') as {
      requireOptionalNativeModule?: <T>(name: string) => T | null;
    };
    cachedNativeModule = requireOptionalNativeModule?.<NativeDocScannerModuleShape>('TideHandDocScanner') ?? null;
  } catch {
    cachedNativeModule = null;
  }
  return cachedNativeModule;
}

export function isNativeDocScannerAvailable(nativeOverride?: NativeDocScannerModuleShape | null): boolean {
  const mod = nativeOverride !== undefined ? nativeOverride : getNativeModule();
  if (!mod?.scanDocument) return false;
  if (typeof mod.isSupported === 'function') {
    try {
      return Boolean(mod.isSupported());
    } catch {
      return false;
    }
  }
  return true;
}

function normalizeNativePages(rawPages: NativeScanRawResult['pages']): ScannedDocumentPage[] {
  if (!Array.isArray(rawPages)) return [];
  const pages: ScannedDocumentPage[] = [];
  for (let i = 0; i < rawPages.length; i++) {
    const item = rawPages[i];
    if (!item || typeof item.uri !== 'string' || !item.uri.trim()) continue;
    pages.push({
      uri: item.uri.trim(),
      width: typeof item.width === 'number' && Number.isFinite(item.width) ? Math.max(0, Math.round(item.width)) : 0,
      height:
        typeof item.height === 'number' && Number.isFinite(item.height) ? Math.max(0, Math.round(item.height)) : 0,
      name:
        typeof item.name === 'string' && item.name.trim()
          ? item.name.trim()
          : `scan-page-${String(i + 1).padStart(3, '0')}.jpg`,
      mimeType: typeof item.mimeType === 'string' && item.mimeType.trim() ? item.mimeType.trim() : 'image/jpeg',
      ...(typeof item.size === 'number' && Number.isFinite(item.size) ? { size: item.size } : {}),
    });
  }
  return pages;
}

async function runCameraFallback(
  fallbackCamera?: () => Promise<CameraFallbackAsset | null>,
): Promise<DocScannerResult> {
  const pickFn =
    fallbackCamera ??
    (async () => {
      const picker = require('../../src/features/media/pickerClient') as {
        selectPhotoFromCamera: () => Promise<CameraFallbackAsset | null>;
      };
      return picker.selectPhotoFromCamera();
    });
  const photo = await pickFn();
  if (!photo) {
    return { cancelled: true, pages: [], engine: 'camera_fallback' };
  }
  return {
    cancelled: false,
    pages: [
      {
        uri: photo.uri,
        width: typeof photo.width === 'number' ? photo.width : 0,
        height: typeof photo.height === 'number' ? photo.height : 0,
        name: photo.name || `scan-${Date.now()}.jpg`,
        mimeType: photo.mimeType || 'image/jpeg',
        ...(typeof photo.fileSize === 'number' ? { size: photo.fileSize } : {}),
      },
    ],
    engine: 'camera_fallback',
  };
}

/**
 * Launches the native document scanner (iOS VisionKit / Android ML Kit) and
 * transparently falls back to the standard system camera when the native module
 * is absent, unsupported (e.g., iOS Simulator), or Google Play Services / ML Kit
 * is unavailable on domestic Android ROMs.
 */
export async function scanDocument(options?: DocScannerOptions, deps?: ScanDocumentDeps): Promise<DocScannerResult> {
  const maxPages =
    typeof options?.maxPages === 'number' && Number.isFinite(options.maxPages)
      ? Math.max(1, Math.min(50, Math.floor(options.maxPages)))
      : 24;
  const outputFormat: DocScannerOutputFormat = options?.outputFormat === 'pdf' ? 'pdf' : 'images';

  const mod = deps?.nativeModule !== undefined ? deps.nativeModule : getNativeModule();
  if (mod?.scanDocument) {
    let supported = true;
    if (typeof mod.isSupported === 'function') {
      try {
        supported = Boolean(mod.isSupported());
      } catch {
        supported = false;
      }
    }
    if (supported) {
      try {
        const raw = await mod.scanDocument({ maxPages, outputFormat });
        if (raw && !raw.unsupported && !raw.fallbackRequired) {
          const engine: DocScannerEngine =
            raw.engine === 'visionkit' || raw.engine === 'mlkit' ? raw.engine : 'visionkit';
          if (raw.cancelled) {
            return { cancelled: true, pages: [], engine };
          }
          const pages = normalizeNativePages(raw.pages);
          const pdfUri = typeof raw.pdfUri === 'string' && raw.pdfUri.trim() ? raw.pdfUri.trim() : undefined;
          return {
            cancelled: pages.length === 0 && !pdfUri,
            pages,
            ...(pdfUri ? { pdfUri } : {}),
            engine,
          };
        }
      } catch {
        // Silently degrade to camera fallback when native scanning fails or ML Kit module is unavailable.
      }
    }
  }

  return runCameraFallback(deps?.fallbackCamera);
}

/**
 * Purges temporary scanned files stored in the native cache directory (`tidehand-scans/`).
 */
export async function cleanupScanCache(nativeOverride?: NativeDocScannerModuleShape | null): Promise<void> {
  const mod = nativeOverride !== undefined ? nativeOverride : getNativeModule();
  if (!mod?.cleanupScanCache) return;
  try {
    await mod.cleanupScanCache();
  } catch {
    // Best-effort cleanup.
  }
}
