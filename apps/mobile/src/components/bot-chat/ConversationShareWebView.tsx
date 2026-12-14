import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import * as FileSystem from 'expo-file-system';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';
import { buildConversationShareFilename } from '@tidehand/composer-kit';

export interface ConversationShareExportResult {
  base64: string;
  width: number;
  height: number;
}

export interface ConversationShareWebViewHandle {
  exportPng: (html: string, scale?: number) => Promise<ConversationShareExportResult>;
  cancel: () => void;
}

const SHARE_EXPORT_TIMEOUT_MS = 20_000;
const SHARE_TEMP_DIR_NAME = 'tidehand-share';
const MAX_RETAINED_TEMP_PNGS = 3;

function getShareTempDir(): string {
  const base = FileSystem.cacheDirectory ?? FileSystem.documentDirectory;
  if (!base) {
    throw new Error('SHARE_CACHE_UNAVAILABLE');
  }
  return `${base.endsWith('/') ? base : `${base}/`}${SHARE_TEMP_DIR_NAME}/`;
}

/**
 * Removes older temporary share PNGs from cache, keeping at most `keepCount` newest files.
 */
export async function pruneConversationSharePngTemps(keepCount = MAX_RETAINED_TEMP_PNGS - 1): Promise<void> {
  try {
    const dir = getShareTempDir();
    const dirInfo = await FileSystem.getInfoAsync(dir);
    if (!dirInfo.exists) return;
    const entries = await FileSystem.readDirectoryAsync(dir);
    const pngs = entries.filter((name) => name.endsWith('.png'));
    if (pngs.length <= keepCount) return;

    const withTimes = await Promise.all(
      pngs.map(async (name) => {
        const uri = `${dir}${name}`;
        const info = await FileSystem.getInfoAsync(uri);
        const mtime =
          info.exists && 'modificationTime' in info && typeof info.modificationTime === 'number'
            ? info.modificationTime
            : 0;
        return { uri, mtime };
      }),
    );
    withTimes.sort((a, b) => b.mtime - a.mtime);
    const stale = withTimes.slice(Math.max(0, keepCount));
    await Promise.all(
      stale.map((item) =>
        FileSystem.deleteAsync(item.uri, { idempotent: true }).catch(() => {
          // Best-effort temp cleanup.
        }),
      ),
    );
  } catch {
    // Best-effort temp cleanup should never block share flow.
  }
}

let tempFileSeq = 0;

/**
 * Writes a base64-encoded PNG to the app cache directory and prunes older exports.
 */
export async function writeConversationSharePngTemp(base64: string, prefix = 'tidehand-share'): Promise<string> {
  const dir = getShareTempDir();
  await FileSystem.makeDirectoryAsync(dir, { intermediates: true });
  await pruneConversationSharePngTemps(MAX_RETAINED_TEMP_PNGS - 1);
  const now = new Date();
  tempFileSeq += 1;
  const baseName = buildConversationShareFilename(prefix, now).replace(/\.png$/i, '');
  const sec = String(now.getSeconds()).padStart(2, '0');
  const filename = `${baseName}${sec}-${tempFileSeq}.png`;
  const targetUri = `${dir}${filename}`;
  await FileSystem.writeAsStringAsync(targetUri, base64, {
    encoding: FileSystem.EncodingType.Base64,
  });
  return targetUri;
}

interface PendingJob {
  id: string;
  scale: number;
  triggered: boolean;
  timer: ReturnType<typeof setTimeout>;
  resolve: (result: ConversationShareExportResult) => void;
  reject: (err: Error) => void;
}

/**
 * Invisible, zero-egress offscreen WebView mounted only while rendering a conversation
 * long-image PNG. Unmounts automatically after export finishes so memory is reclaimed.
 */
export const ConversationShareWebView = forwardRef<ConversationShareWebViewHandle, { width?: number }>(
  function ConversationShareWebView(props, ref) {
    const logicalWidth = props.width ?? 390;
    const webViewRef = useRef<WebView>(null);
    const [activeJob, setActiveJob] = useState<{ key: number; html: string } | null>(null);
    const pendingRef = useRef<PendingJob | null>(null);
    const seqRef = useRef(0);

    const settlePending = useCallback(
      (outcome: { ok: true; value: ConversationShareExportResult } | { ok: false; error: Error }) => {
        const job = pendingRef.current;
        if (!job) return;
        pendingRef.current = null;
        clearTimeout(job.timer);
        setActiveJob(null);
        if (outcome.ok) {
          job.resolve(outcome.value);
        } else {
          job.reject(outcome.error);
        }
      },
      [],
    );

    useEffect(() => {
      return () => {
        const job = pendingRef.current;
        if (job) {
          pendingRef.current = null;
          clearTimeout(job.timer);
          job.reject(new Error('SHARE_EXPORT_UNMOUNTED'));
        }
      };
    }, []);

    useImperativeHandle(
      ref,
      () => ({
        exportPng(html: string, scale = 2): Promise<ConversationShareExportResult> {
          if (pendingRef.current) {
            settlePending({ ok: false, error: new Error('SHARE_EXPORT_SUPERSEDED') });
          }
          seqRef.current += 1;
          const jobId = `share-${seqRef.current}`;
          return new Promise<ConversationShareExportResult>((resolve, reject) => {
            const timer = setTimeout(() => {
              settlePending({ ok: false, error: new Error('SHARE_EXPORT_TIMEOUT') });
            }, SHARE_EXPORT_TIMEOUT_MS);
            pendingRef.current = {
              id: jobId,
              scale,
              triggered: false,
              timer,
              resolve,
              reject,
            };
            setActiveJob({ key: seqRef.current, html });
          });
        },
        cancel() {
          if (pendingRef.current) {
            settlePending({ ok: false, error: new Error('SHARE_EXPORT_CANCELLED') });
          } else {
            setActiveJob(null);
          }
        },
      }),
      [settlePending],
    );

    const triggerExportInWebView = useCallback(() => {
      const job = pendingRef.current;
      if (!job || job.triggered || !webViewRef.current) return;
      job.triggered = true;
      const script = `window.__tidehandShareExportPng && window.__tidehandShareExportPng(${JSON.stringify(job.id)}, ${job.scale}); true;`;
      webViewRef.current.injectJavaScript(script);
    }, []);

    const handleMessage = useCallback(
      (event: WebViewMessageEvent) => {
        const raw = event.nativeEvent.data;
        if (!raw) return;
        let payload: Record<string, unknown>;
        try {
          payload = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          return;
        }
        if (payload.type === 'tidehand-share-ready') {
          triggerExportInWebView();
          return;
        }
        if (payload.type === 'tidehand-share-export') {
          const job = pendingRef.current;
          if (!job || payload.id !== job.id) return;
          if (payload.ok && typeof payload.base64 === 'string' && payload.base64.length > 0) {
            settlePending({
              ok: true,
              value: {
                base64: payload.base64,
                width: typeof payload.width === 'number' ? payload.width : logicalWidth,
                height: typeof payload.height === 'number' ? payload.height : 0,
              },
            });
          } else {
            const code = typeof payload.error === 'string' ? payload.error : 'SHARE_EXPORT_FAILED';
            settlePending({ ok: false, error: new Error(code) });
          }
        }
      },
      [logicalWidth, settlePending, triggerExportInWebView],
    );

    const handleError = useCallback(() => {
      settlePending({ ok: false, error: new Error('SHARE_WEBVIEW_ERROR') });
    }, [settlePending]);

    if (!activeJob) return null;

    return (
      <View pointerEvents="none" style={[styles.offscreenHost, { width: logicalWidth }]}>
        <WebView
          key={activeJob.key}
          ref={webViewRef}
          source={{ html: activeJob.html }}
          originWhitelist={['about:blank', 'data:*']}
          mixedContentMode="never"
          onShouldStartLoadWithRequest={(req) => req.url === 'about:blank' || req.url.startsWith('data:')}
          javaScriptEnabled
          domStorageEnabled={false}
          allowFileAccess={false}
          allowUniversalAccessFromFileURLs={false}
          scrollEnabled={false}
          bounces={false}
          showsVerticalScrollIndicator={false}
          showsHorizontalScrollIndicator={false}
          onMessage={handleMessage}
          onError={handleError}
          onLoadEnd={triggerExportInWebView}
          style={[styles.webView, { width: logicalWidth }]}
        />
      </View>
    );
  },
);

const styles = StyleSheet.create({
  offscreenHost: {
    position: 'absolute',
    left: -10_000,
    top: 0,
    height: 800,
    opacity: 0,
    overflow: 'hidden',
  },
  webView: {
    flex: 1,
    backgroundColor: 'transparent',
  },
});
