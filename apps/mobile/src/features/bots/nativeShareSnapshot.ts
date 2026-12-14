export interface NativeShareSnapshotResult {
  base64: string;
  width: number;
  height: number;
}

interface TideHandShareSnapshotNativeModule {
  renderHtmlToPng: (html: string, width: number, scale: number) => Promise<NativeShareSnapshotResult>;
  cancel?: () => Promise<void>;
}

let cachedModule: TideHandShareSnapshotNativeModule | null | undefined;

function getNativeShareSnapshotModule(): TideHandShareSnapshotNativeModule | null {
  if (cachedModule !== undefined) return cachedModule;
  try {
    const { requireOptionalNativeModule } = require('expo-modules-core') as {
      requireOptionalNativeModule?: (name: string) => TideHandShareSnapshotNativeModule | null;
    };
    const mod = requireOptionalNativeModule?.('TideHandShareSnapshot') ?? null;
    cachedModule = mod && typeof mod.renderHtmlToPng === 'function' ? mod : null;
  } catch {
    cachedModule = null;
  }
  return cachedModule;
}

export function isNativeShareSnapshotAvailable(): boolean {
  return getNativeShareSnapshotModule() !== null;
}

/**
 * Best-effort cancellation of any active native snapshot render (iOS/Android).
 */
export function cancelNativeShareSnapshot(): void {
  const mod = getNativeShareSnapshotModule();
  if (mod && typeof mod.cancel === 'function') {
    void mod.cancel().catch(() => {
      // Best-effort cancellation.
    });
  }
}

/**
 * Converts target physical pixel dimensions into React Native logical pt/dp dimensions
 * so `<Svg width={...} height={...}>` + `toDataURL()` (which multiplies by screen DPR on
 * both iOS UIGraphicsImageRenderer and Android SvgView) outputs exact target pixel sizes
 * without overshooting the 12M-pixel OOM ceiling on 3x devices.
 */
export function computeSvgMountedDimensions(
  renderWidth: number,
  renderHeight: number,
  pixelRatio: number,
): { width: number; height: number } {
  const safeDpr = Math.max(1, Number.isFinite(pixelRatio) ? pixelRatio : 1);
  return {
    width: Math.max(1, Math.round(renderWidth / safeDpr)),
    height: Math.max(1, Math.round(renderHeight / safeDpr)),
  };
}

/**
 * Extracts a stable semantic error code across JS Errors and Expo native promise rejections
 * (which may carry `err.code` or embed the code inside `err.message`).
 */
export function normalizeShareExportErrorCode(err: unknown): string {
  if (!err || typeof err !== 'object') {
    return typeof err === 'string' ? err : '';
  }
  const record = err as { code?: unknown; message?: unknown };
  const rawCode = typeof record.code === 'string' ? record.code.trim() : '';
  const rawMsg = typeof record.message === 'string' ? record.message.trim() : '';
  for (const candidate of [rawCode, rawMsg]) {
    if (!candidate) continue;
    if (candidate.includes('SHARE_CONTENT_TOO_LARGE')) return 'SHARE_CONTENT_TOO_LARGE';
    if (candidate.includes('SHARE_EXPORT_CANCELLED')) return 'SHARE_EXPORT_CANCELLED';
    if (candidate.includes('SHARE_EXPORT_UNMOUNTED')) return 'SHARE_EXPORT_UNMOUNTED';
    if (candidate.includes('SHARE_EXPORT_SUPERSEDED')) return 'SHARE_EXPORT_SUPERSEDED';
    if (candidate.includes('SHARE_EXPORT_TIMEOUT')) return 'SHARE_EXPORT_TIMEOUT';
  }
  return rawCode || rawMsg;
}

/**
 * Renders an offline zero-script conversation share HTML document via the compiled
 * `TideHandShareSnapshot` native module (iOS `WKWebView.takeSnapshot` / Android `WebView.draw`).
 */
export async function renderShareHtmlToPngNative(opts: {
  html: string;
  width: number;
  scale?: number;
}): Promise<NativeShareSnapshotResult> {
  const mod = getNativeShareSnapshotModule();
  if (!mod) {
    throw new Error('SHARE_NATIVE_MODULE_UNAVAILABLE');
  }
  const raw = await mod.renderHtmlToPng(opts.html, opts.width, opts.scale ?? 2);
  const cleanBase64 = typeof raw?.base64 === 'string' ? raw.base64.replace(/\s+/g, '') : '';
  if (!cleanBase64) {
    throw new Error('ERR_SHARE_EMPTY_NATIVE_OUTPUT');
  }
  return {
    base64: cleanBase64,
    width: typeof raw.width === 'number' && raw.width > 0 ? raw.width : opts.width,
    height: typeof raw.height === 'number' && raw.height > 0 ? raw.height : 0,
  };
}

export interface ExportMobileSharePngOptions {
  html: string;
  width: number;
  scale?: number;
  /** Optional injection point for unit tests or custom native bridges. */
  nativeRenderer?:
    | ((opts: { html: string; width: number; scale: number }) => Promise<NativeShareSnapshotResult>)
    | null;
  svgFallback: () => Promise<NativeShareSnapshotResult>;
  onFallback?: (reasonCode: string, err: unknown) => void;
}

/**
 * Orchestrates Mobile's two-tier long-image PNG export:
 * 1. Primary: Native WebView tiled snapshot (`TideHandShareSnapshot`) for pixel-exact HTML/MathML/table fidelity.
 * 2. Fallback: Pure-JS `react-native-svg` (`svg.toDataURL()`) so older binaries (OTA) and edge-case
 *    native snapshot failures still export cleanly without ever hitting WebView `<foreignObject>` tainting.
 */
export async function exportConversationSharePngWithFallback(
  options: ExportMobileSharePngOptions,
): Promise<{ result: NativeShareSnapshotResult; engine: 'native' | 'svg' }> {
  const scale = options.scale ?? 2;
  const nativeFn =
    options.nativeRenderer !== undefined
      ? options.nativeRenderer
      : isNativeShareSnapshotAvailable()
        ? renderShareHtmlToPngNative
        : null;

  if (nativeFn) {
    try {
      const result = await nativeFn({ html: options.html, width: options.width, scale });
      if (result.base64.length > 0) {
        return { result, engine: 'native' };
      }
      options.onFallback?.('ERR_SHARE_EMPTY_NATIVE_OUTPUT', new Error('ERR_SHARE_EMPTY_NATIVE_OUTPUT'));
    } catch (err) {
      const code = normalizeShareExportErrorCode(err);
      if (
        code === 'SHARE_CONTENT_TOO_LARGE' ||
        code === 'SHARE_EXPORT_CANCELLED' ||
        code === 'SHARE_EXPORT_UNMOUNTED'
      ) {
        throw new Error(code);
      }
      options.onFallback?.(code || 'ERR_SHARE_NATIVE_FAILED', err);
    }
  }

  const fallbackResult = await options.svgFallback();
  return { result: fallbackResult, engine: 'svg' };
}
