import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { StyleSheet, View } from 'react-native';
import { sharedMermaidDiagramStore } from '../../features/media/mermaidDiagramStore';
import {
  getCachedMermaidWebViewRuntime,
  loadMermaidWebViewRuntime,
  type MermaidWebViewRuntime,
} from '../../features/media/mermaidRuntimeAsset';
import {
  buildMermaidDispatchScript,
  buildMermaidOffscreenHostHtml,
  isMermaidWebViewNavigationAllowed,
  parseMermaidHostMessage,
} from '../../features/media/mermaidWebViewHtml';
import { SandboxedWebView, type SandboxedWebViewHandle, type WebViewMessageEvent } from './SandboxedWebView';

/**
 * Single lazily-mounted offscreen Mermaid rendering worker mounted once at app root.
 *
 * - Mounts its `<SandboxedWebView>` ONLY when the Tier 2 Mermaid queue is non-empty.
 * - Unmounts automatically after 60s of idle time to reclaim WebView memory.
 * - Loads `mermaid.cgz` once per app session and processes jobs serially into cached PNGs
 *   so message lists never mount inline WebViews for Mermaid diagrams.
 */
export const MermaidRendererHost = React.memo(function MermaidRendererHost() {
  const snapshot = useSyncExternalStore(
    sharedMermaidDiagramStore.subscribeHost,
    sharedMermaidDiagramStore.getHostSnapshot,
    sharedMermaidDiagramStore.getHostSnapshot,
  );
  const [runtime, setRuntime] = useState<MermaidWebViewRuntime | null>(() => getCachedMermaidWebViewRuntime());
  const webViewRef = useRef<SandboxedWebViewHandle | null>(null);
  const lastDispatchedKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (!snapshot.hostMounted) {
      lastDispatchedKeyRef.current = null;
      return;
    }
    const cached = getCachedMermaidWebViewRuntime();
    if (cached) {
      setRuntime(cached);
      return;
    }
    let cancelled = false;
    void loadMermaidWebViewRuntime()
      .then((loaded) => {
        if (!cancelled) setRuntime(loaded);
      })
      .catch((err) => {
        if (!cancelled) {
          sharedMermaidDiagramStore.handleRuntimeLoadError(
            err instanceof Error ? err.message : 'MERMAID_RUNTIME_LOAD_FAILED',
          );
        }
      });
    return () => {
      cancelled = true;
    };
  }, [snapshot.hostMounted]);

  useEffect(() => {
    if (!snapshot.hostMounted || !snapshot.hostReady) {
      lastDispatchedKeyRef.current = null;
      return;
    }
    if (!snapshot.activeJob || !webViewRef.current) {
      return;
    }
    const dispatchKey = `${snapshot.hostMountNonce}:${snapshot.activeJob.jobId}`;
    if (lastDispatchedKeyRef.current === dispatchKey) return;
    lastDispatchedKeyRef.current = dispatchKey;
    webViewRef.current.injectJavaScript(buildMermaidDispatchScript(snapshot.activeJob));
  }, [snapshot.activeJob, snapshot.hostMountNonce, snapshot.hostMounted, snapshot.hostReady]);

  const html = useMemo(() => {
    if (!snapshot.hostMounted || !runtime) return '';
    return buildMermaidOffscreenHostHtml(runtime);
  }, [runtime, snapshot.hostMounted]);

  if (!snapshot.hostMounted || !html) {
    return null;
  }

  const handleMessage = (event: WebViewMessageEvent) => {
    const parsed = parseMermaidHostMessage(event.nativeEvent.data);
    if (!parsed) return;
    sharedMermaidDiagramStore.handleHostMessage(parsed);
  };

  return (
    <View
      pointerEvents="none"
      accessible={false}
      importantForAccessibility="no-hide-descendants"
      style={styles.offscreenHost}
    >
      <SandboxedWebView
        key={`mermaid-offscreen-${snapshot.hostMountNonce}`}
        ref={webViewRef}
        slotPriority="modal"
        maxAutoRemounts={0}
        originWhitelist={['about:blank', 'data:*', 'blob:*']}
        source={{ html }}
        javaScriptEnabled
        domStorageEnabled={false}
        mixedContentMode="never"
        allowFileAccess={false}
        scrollEnabled={false}
        onMessage={handleMessage}
        onError={() => sharedMermaidDiagramStore.handleHostCrash()}
        onCrashFallback={() => sharedMermaidDiagramStore.handleHostCrash()}
        onSlotReleased={() => sharedMermaidDiagramStore.handleHostDetached()}
        onSlotAvailabilityChange={(available) => sharedMermaidDiagramStore.handleHostSlotAvailability(available)}
        onShouldStartLoadWithRequest={(req) => isMermaidWebViewNavigationAllowed(req.url)}
        style={styles.webView}
      />
    </View>
  );
});

const styles = StyleSheet.create({
  offscreenHost: {
    position: 'absolute',
    left: -9999,
    top: -9999,
    width: 1,
    height: 1,
    opacity: 0,
    overflow: 'hidden',
  },
  webView: {
    width: 1,
    height: 1,
    backgroundColor: 'transparent',
  },
});
