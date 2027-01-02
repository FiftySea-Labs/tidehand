import type { DeferredHtmlAssetDescriptor } from '@tidehand/remote-protocol';
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type { SandboxedWebViewHandle } from '../../components/rich-content/SandboxedWebView';
import { hydrateDeferredAssetsPool, type MobileHtmlHydrationProgress } from './mobileHtmlDeferredAssetsCore';

export {
  buildDeferredHydrationChunkScripts,
  HTML_HYDRATION_BASE64_CHUNK_CHARS,
  hydrateDeferredAssetsPool,
  MAX_MOBILE_HTML_HYDRATION_BYTES,
  type HydrateDeferredAssetsParams,
  type MobileHtmlHydrationProgress,
} from './mobileHtmlDeferredAssetsCore';

function loadExpoFileSystemSafe(): typeof import('expo-file-system') | null {
  try {
    return require('expo-file-system') as typeof import('expo-file-system');
  } catch {
    return null;
  }
}

export async function readLocalUriAsBase64(localUri: string): Promise<string> {
  const fsMod = loadExpoFileSystemSafe();
  if (!fsMod) throw new Error('FILESYSTEM_UNAVAILABLE');
  return fsMod.readAsStringAsync(localUri, { encoding: fsMod.EncodingType.Base64 });
}

const IDLE_PROGRESS: MobileHtmlHydrationProgress = {
  hydrating: false,
  loadedCount: 0,
  totalCount: 0,
  failedCount: 0,
};

function isSameProgress(a: MobileHtmlHydrationProgress, b: MobileHtmlHydrationProgress): boolean {
  return (
    a.hydrating === b.hydrating &&
    a.loadedCount === b.loadedCount &&
    a.totalCount === b.totalCount &&
    a.failedCount === b.failedCount
  );
}

export function useMobileHtmlDeferredAssets(params: {
  scopeKey: string;
  deferredAssets?: readonly DeferredHtmlAssetDescriptor[];
  isOnline: boolean;
  readyTick: number;
  webViewRef: RefObject<SandboxedWebViewHandle | null>;
  onDownloadAsset?: (
    relPath: string,
    onProgress: (percent: number) => void,
    cacheHint?: { sha256?: string; fileName?: string; signal?: AbortSignal },
  ) => Promise<{ localUri: string; base64?: string }>;
}) {
  const { scopeKey, deferredAssets, isOnline, readyTick, webViewRef, onDownloadAsset } = params;
  const [progress, setProgress] = useState<MobileHtmlHydrationProgress>(IDLE_PROGRESS);
  const [retrySeq, setRetrySeq] = useState(0);
  const memoryBase64CacheRef = useRef<Map<string, string>>(new Map());
  const prevScopeRef = useRef<string>(scopeKey);
  const deferredAssetsRef = useRef(deferredAssets);
  deferredAssetsRef.current = deferredAssets;
  const onDownloadAssetRef = useRef(onDownloadAsset);
  onDownloadAssetRef.current = onDownloadAsset;
  const hasDownloader = Boolean(onDownloadAsset);

  const updateProgress = useCallback((next: MobileHtmlHydrationProgress) => {
    setProgress((prev) => (isSameProgress(prev, next) ? prev : next));
  }, []);

  useEffect(() => {
    if (prevScopeRef.current !== scopeKey) {
      prevScopeRef.current = scopeKey;
      memoryBase64CacheRef.current.clear();
      updateProgress(IDLE_PROGRESS);
    }
  }, [scopeKey, updateProgress]);

  const deferredKey = (deferredAssets ?? []).map((a) => `${a.id}:${a.sha256}`).join('|');

  useEffect(() => {
    const list = deferredAssetsRef.current ?? [];
    if (list.length === 0 || !isOnline || !hasDownloader || readyTick <= 0) {
      if (list.length === 0) {
        updateProgress(IDLE_PROGRESS);
      }
      return;
    }

    const controller = new AbortController();
    void hydrateDeferredAssetsPool({
      assets: list,
      signal: controller.signal,
      cache: memoryBase64CacheRef.current,
      fetchBase64: async (asset, signal) => {
        if (signal.aborted) throw new Error('ABORTED');
        const downloader = onDownloadAssetRef.current;
        if (!downloader) throw new Error('DOWNLOADER_UNAVAILABLE');
        const dl = await downloader(asset.relPath, () => {}, {
          sha256: asset.sha256,
          fileName: asset.relPath.split('/').pop() || 'asset',
          signal,
        });
        if (signal.aborted) throw new Error('ABORTED');
        if (typeof dl.base64 === 'string' && dl.base64.length > 0) {
          return dl.base64;
        }
        return readLocalUriAsBase64(dl.localUri);
      },
      injectScript: (script) => {
        webViewRef.current?.injectJavaScript(script);
      },
      onProgress: (next) => {
        if (!controller.signal.aborted) updateProgress(next);
      },
    });

    return () => {
      controller.abort();
    };
  }, [scopeKey, deferredKey, isOnline, hasDownloader, readyTick, retrySeq, webViewRef, updateProgress]);

  const retry = useCallback(() => {
    setRetrySeq((n) => n + 1);
  }, []);

  return {
    ...progress,
    retry,
  };
}
