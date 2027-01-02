import type { DeferredHtmlAssetDescriptor, DeferredHtmlAssetKind } from '@tidehand/remote-protocol';

/** Chunk size for RN WebView `injectJavaScript` calls (matches MobilePdfPreview). */
export const HTML_HYDRATION_BASE64_CHUNK_CHARS = 512 * 1024;
/** Aggregate decoded byte ceiling hydrated into a single Mobile WebView instance. */
export const MAX_MOBILE_HTML_HYDRATION_BYTES = 16 * 1024 * 1024;
const SAFE_ASSET_ID_RE = /^a[0-9]{1,3}$/;

/**
 * Splits a base64 asset payload into safe, bounded `injectJavaScript` chunks targeting
 * the frozen `window.__thHydrateChunk` bridge inside `SandboxedWebView`.
 */
export function buildDeferredHydrationChunkScripts(params: {
  id: string;
  base64: string;
  mimeType: string;
  kind: DeferredHtmlAssetKind;
  chunkSize?: number;
}): string[] {
  if (!SAFE_ASSET_ID_RE.test(params.id)) return [];
  const chunkSize = Math.max(4096, params.chunkSize ?? HTML_HYDRATION_BASE64_CHUNK_CHARS);
  const b64 = params.base64;
  const total = Math.max(1, Math.ceil(b64.length / chunkSize));
  const scripts: string[] = [];
  for (let seq = 0; seq < total; seq += 1) {
    const slice = b64.slice(seq * chunkSize, (seq + 1) * chunkSize);
    const args = [
      JSON.stringify(params.id),
      String(seq),
      String(total),
      JSON.stringify(slice),
      JSON.stringify(params.mimeType || 'application/octet-stream'),
      JSON.stringify(params.kind),
    ].join(',');
    scripts.push(`window.__thHydrateChunk&&window.__thHydrateChunk(${args});true;`);
  }
  return scripts;
}

export interface MobileHtmlHydrationProgress {
  hydrating: boolean;
  loadedCount: number;
  totalCount: number;
  failedCount: number;
}

export interface HydrateDeferredAssetsParams {
  assets: readonly DeferredHtmlAssetDescriptor[];
  signal: AbortSignal;
  concurrency?: number;
  maxTotalBytes?: number;
  cache?: Map<string, string>;
  fetchBase64: (asset: DeferredHtmlAssetDescriptor, signal: AbortSignal) => Promise<string>;
  injectScript: (script: string) => void;
  onProgress?: (progress: MobileHtmlHydrationProgress) => void;
}

/**
 * Pure async orchestrator for Mobile Layer 2B progressive deferred HTML asset hydration.
 * Pulls each deferred asset concurrently (respecting AbortSignal and total RAM budget)
 * and streams chunked `injectJavaScript` calls into the active WebView.
 */
export async function hydrateDeferredAssetsPool(
  params: HydrateDeferredAssetsParams,
): Promise<MobileHtmlHydrationProgress> {
  const { assets, signal, fetchBase64, injectScript, onProgress } = params;
  const maxTotalBytes = params.maxTotalBytes ?? MAX_MOBILE_HTML_HYDRATION_BYTES;
  const concurrency = Math.max(1, Math.min(4, params.concurrency ?? 2));
  const cache = params.cache ?? new Map<string, string>();

  const eligible: DeferredHtmlAssetDescriptor[] = [];
  let budgetedBytes = 0;
  for (const item of assets) {
    if (!SAFE_ASSET_ID_RE.test(item.id)) continue;
    if (item.bytes <= 0 || budgetedBytes + item.bytes > maxTotalBytes) continue;
    eligible.push(item);
    budgetedBytes += item.bytes;
  }

  const totalCount = eligible.length;
  if (totalCount === 0) {
    const done: MobileHtmlHydrationProgress = { hydrating: false, loadedCount: 0, totalCount: 0, failedCount: 0 };
    onProgress?.(done);
    return done;
  }

  let loadedCount = 0;
  let failedCount = 0;
  let nextIdx = 0;

  const emit = (hydrating: boolean) => {
    if (signal.aborted) return;
    onProgress?.({ hydrating, loadedCount, totalCount, failedCount });
  };
  emit(true);

  const runWorker = async () => {
    while (!signal.aborted) {
      const idx = nextIdx++;
      if (idx >= eligible.length) return;
      const item = eligible[idx]!;
      try {
        const cacheKey = `${item.id}:${item.sha256}`;
        let base64 = cache.get(cacheKey);
        if (!base64) {
          base64 = await fetchBase64(item, signal);
          if (signal.aborted) return;
          cache.set(cacheKey, base64);
        }
        const scripts = buildDeferredHydrationChunkScripts({
          id: item.id,
          base64,
          mimeType: item.mimeType,
          kind: item.kind,
        });
        for (const script of scripts) {
          if (signal.aborted) return;
          injectScript(script);
        }
        loadedCount += 1;
      } catch {
        if (signal.aborted) return;
        failedCount += 1;
      }
      emit(loadedCount + failedCount < totalCount);
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, totalCount) }, () => runWorker()));
  const finalState: MobileHtmlHydrationProgress = {
    hydrating: false,
    loadedCount,
    totalCount,
    failedCount,
  };
  emit(false);
  return finalState;
}
