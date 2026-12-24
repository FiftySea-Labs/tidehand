import * as Clipboard from 'expo-clipboard';
import * as FileSystem from 'expo-file-system';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { loadPdfCMapBase64, loadPdfWebViewRuntime, type PdfWebViewRuntime } from '../../features/media/pdfRuntimeAsset';
import {
  buildPdfThemeUpdateScript,
  schedulePdfChunkTransfer,
  type PdfChunkTransferHandle,
} from '../../features/media/pdfChunkPump';
import {
  buildPdfWebViewHtml,
  isPdfWebViewNavigationAllowed,
  MAX_MOBILE_PDF_PREVIEW_BYTES,
  parsePdfWebViewMessage,
  splitPdfBase64Chunks,
  type PdfWebViewHighlightItem,
  type PdfWebViewHighlightRect,
} from '../../features/media/pdfWebViewHtml';
import { shareFileSafely } from '../../features/media/safeSharing';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { MOBILE_PDF_HIGHLIGHT_TOKENS } from '../../theme/tokens';
import { Reicon } from '../Reicon';
import { mobileToast } from '../toast';
import { deleteCachedPdfBase64, readCachedPdfBase64, writeCachedPdfBase64 } from './pdfBase64MemoryCache';
import { SandboxedWebView, type SandboxedWebViewHandle, type WebViewMessageEvent } from './SandboxedWebView';
import type { WebViewSlotPriority } from './webViewBudget';

const MAX_WEBVIEW_CRASH_RECOVERIES = 2;

/**
 * Cross-platform (Android + iOS) zero-egress PDF document viewer powered by the bundled
 * `pdf.cgz` PDF.js runtime inside a strict-CSP WebView.
 */
export function MobilePdfPreview(props: {
  localUri: string;
  name: string;
  language: MobileLanguage;
  compact?: boolean;
  active?: boolean;
  bottomInset?: number;
  slotPriority?: WebViewSlotPriority;
  targetPage?: number;
  targetPageSeq?: number;
  onPageChange?: (page: number, totalPages: number) => void;
  onExpandFullscreen?: () => void;
  onClipSelection?: (params: { page: number; quote: string }) => void;
  onAskSelection?: (params: { page: number; quote: string }) => void;
  highlights?: readonly PdfWebViewHighlightItem[];
  onHighlightSelection?: (params: {
    page: number;
    quote: string;
    rects: PdfWebViewHighlightRect[];
    color: 'amber' | 'coral' | 'sage' | 'sky' | 'lavender';
  }) => void;
  onTapHighlight?: (params: { id: string; page: number }) => void;
}) {
  const {
    localUri,
    name,
    language,
    compact = false,
    active = true,
    bottomInset = 0,
    slotPriority = 'modal',
    targetPage,
    targetPageSeq,
    onPageChange,
    onExpandFullscreen,
    onClipSelection,
    onAskSelection,
    highlights,
    onHighlightSelection,
    onTapHighlight,
  } = props;
  const { theme } = useMobileTheme();
  const webViewRef = useRef<SandboxedWebViewHandle | null>(null);
  const mountedRef = useRef(true);
  const loadRequestIdRef = useRef(0);
  const pdfTransferIdRef = useRef(0);
  const languageRef = useRef(language);
  languageRef.current = language;
  const onPageChangeRef = useRef(onPageChange);
  onPageChangeRef.current = onPageChange;
  const onTapHighlightRef = useRef(onTapHighlight);
  onTapHighlightRef.current = onTapHighlight;
  const targetPageRef = useRef(targetPage);
  targetPageRef.current = targetPage;
  const lastHandledJumpSeqRef = useRef(0);
  const pendingJumpRef = useRef<{ seq: number; page: number } | null>(null);
  if (
    typeof targetPageSeq === 'number' &&
    targetPageSeq > 0 &&
    targetPageSeq !== lastHandledJumpSeqRef.current &&
    pendingJumpRef.current?.seq !== targetPageSeq &&
    typeof targetPage === 'number' &&
    targetPage >= 1
  ) {
    pendingJumpRef.current = { seq: targetPageSeq, page: Math.floor(targetPage) };
  }
  const pendingTargetPageRef = useRef<number | null>(
    !targetPageSeq && targetPage && targetPage > 1 ? Math.floor(targetPage) : null,
  );

  const [runtime, setRuntime] = useState<PdfWebViewRuntime | null>(null);
  // Hold the up-to-40 MiB Base64 payload in a ref (never React state) and clear it immediately
  // once chunked delivery commits to the WebView.
  const pdfBase64Ref = useRef<string | null>(null);
  const pdfPayloadLengthRef = useRef(0);
  const [pdfPayloadVersion, setPdfPayloadVersion] = useState(0);
  const loadingRef = useRef(true);
  const activeTransferRef = useRef<PdfChunkTransferHandle | null>(null);
  const [loading, setLoading] = useState(true);
  const [oversized, setOversized] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [webViewKey, setWebViewKey] = useState(0);
  // Monotonic readiness counter: increments on every `{ type: 'ready' }` bridge message so reloads
  // always re-trigger PDF delivery, and resets to 0 only when the WebView instance mounts/remounts.
  const [readyTick, setReadyTick] = useState(0);

  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(0);
  const [hasStatus, setHasStatus] = useState(false);
  const [slotAvailable, setSlotAvailable] = useState(true);
  const [passwordReason, setPasswordReason] = useState<'needed' | 'incorrect' | null>(null);
  const [passwordInput, setPasswordInput] = useState('');

  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchMatches, setSearchMatches] = useState(0);
  const [activeMatchIndex, setActiveMatchIndex] = useState(-1);
  const [selectedQuote, setSelectedQuote] = useState<{
    text: string;
    page: number;
    rects: PdfWebViewHighlightRect[];
  } | null>(null);

  const [sharing, setSharing] = useState(false);

  const cancelActiveTransfer = useCallback(() => {
    pdfTransferIdRef.current += 1;
    activeTransferRef.current?.cancel();
    activeTransferRef.current = null;
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancelActiveTransfer();
      pdfBase64Ref.current = null;
      pdfPayloadLengthRef.current = 0;
    };
  }, [cancelActiveTransfer]);

  const sendCommand = useCallback((cmd: Record<string, unknown>) => {
    const serialized = JSON.stringify(cmd);
    webViewRef.current?.injectJavaScript(`window.__pdfViewerCmd && window.__pdfViewerCmd(${serialized});true;`);
  }, []);

  const loadSource = useCallback(async () => {
    const requestId = ++loadRequestIdRef.current;
    cancelActiveTransfer();
    loadingRef.current = true;
    setLoading(true);
    setOversized(false);
    setErrorMessage(null);
    setPasswordReason(null);
    pdfBase64Ref.current = null;
    pdfPayloadLengthRef.current = 0;
    setTotalPages(0);
    setHasStatus(false);
    setPage(1);
    try {
      const info = await FileSystem.getInfoAsync(localUri);
      if (!mountedRef.current || requestId !== loadRequestIdRef.current) return;
      if (!info.exists || info.isDirectory) {
        deleteCachedPdfBase64(localUri);
        setErrorMessage(tMobile(languageRef.current, 'mobile.media.pdfLoadFailed'));
        return;
      }
      if (typeof info.size === 'number' && info.size <= 0) {
        deleteCachedPdfBase64(localUri);
        setErrorMessage(tMobile(languageRef.current, 'mobile.media.pdfLoadFailed'));
        return;
      }
      if (typeof info.size === 'number' && info.size > MAX_MOBILE_PDF_PREVIEW_BYTES) {
        deleteCachedPdfBase64(localUri);
        setOversized(true);
        return;
      }
      const fileMeta = {
        size: typeof info.size === 'number' ? info.size : undefined,
        modificationTime: typeof info.modificationTime === 'number' ? info.modificationTime : undefined,
      };
      const cachedB64 = readCachedPdfBase64(localUri, fileMeta);
      if (cachedB64) {
        const loadedRuntime = await loadPdfWebViewRuntime();
        if (!mountedRef.current || requestId !== loadRequestIdRef.current) return;
        setRuntime(loadedRuntime);
        pdfBase64Ref.current = cachedB64;
        pdfPayloadLengthRef.current = cachedB64.length;
        setPdfPayloadVersion((v) => v + 1);
        return;
      }
      const [loadedRuntime, base64] = await Promise.all([
        loadPdfWebViewRuntime(),
        FileSystem.readAsStringAsync(localUri, { encoding: FileSystem.EncodingType.Base64 }),
      ]);
      if (!mountedRef.current || requestId !== loadRequestIdRef.current) return;
      if (!base64 || base64.length === 0) {
        deleteCachedPdfBase64(localUri);
        setErrorMessage(tMobile(languageRef.current, 'mobile.media.pdfLoadFailed'));
        return;
      }
      writeCachedPdfBase64(localUri, base64, fileMeta);
      setRuntime(loadedRuntime);
      pdfBase64Ref.current = base64;
      pdfPayloadLengthRef.current = base64.length;
      setPdfPayloadVersion((v) => v + 1);
    } catch {
      if (!mountedRef.current || requestId !== loadRequestIdRef.current) return;
      setErrorMessage(tMobile(languageRef.current, 'mobile.media.pdfLoadFailed'));
    } finally {
      if (mountedRef.current && requestId === loadRequestIdRef.current) {
        loadingRef.current = false;
        setLoading(false);
      }
    }
  }, [cancelActiveTransfer, localUri]);

  useEffect(() => {
    lastHandledJumpSeqRef.current = 0;
    pendingJumpRef.current = null;
    pendingTargetPageRef.current =
      !targetPageSeq && targetPageRef.current && targetPageRef.current > 1 ? Math.floor(targetPageRef.current) : null;
    setSearchOpen(false);
    setSearchQuery('');
    setSearchMatches(0);
    setActiveMatchIndex(-1);
    setSelectedQuote(null);
    void loadSource();
  }, [loadSource]);

  // Keep the WebView instance key independent of theme mode/colors so switching Light/Dark
  // updates CSS variables via `window.__thSetTheme` instead of tearing down PDF.js.
  const webViewInstanceKey = String(webViewKey);
  const initialThemeVarsRef = useRef({
    background: theme.colors.background,
    text: theme.colors.text,
    muted: theme.colors.muted,
    accent: theme.colors.accent,
  });

  // Keep the HTML shell independent of `name` and live theme changes so switching `localUri`
  // or theme reuses the already-booted PDF.js runtime in place instead of reloading the WebView.
  const html = useMemo(() => {
    if (!runtime) return null;
    return buildPdfWebViewHtml({
      runtime,
      title: 'PDF',
      themeVars: initialThemeVarsRef.current,
    });
  }, [runtime]);

  const showWebView = Boolean(html && !oversized && !errorMessage);

  const lastLoadedPayloadRef = useRef<string | null>(null);
  const prevWebViewKeyRef = useRef<string>(webViewInstanceKey);

  // Reset readiness only when the WebView unmounts or remounts with a new instance key,
  // never clobbering an early `{ type: 'ready' }` emitted during initial mount.
  useEffect(() => {
    if (!showWebView || prevWebViewKeyRef.current !== webViewInstanceKey) {
      prevWebViewKeyRef.current = webViewInstanceKey;
      lastLoadedPayloadRef.current = null;
      cancelActiveTransfer();
      setReadyTick(0);
    }
  }, [cancelActiveTransfer, webViewInstanceKey, showWebView]);

  // Push theme updates into the live WebView without reloading PDF.js or re-transferring bytes.
  useEffect(() => {
    if (readyTick <= 0) return;
    const script = buildPdfThemeUpdateScript({
      background: theme.colors.background,
      text: theme.colors.text,
      muted: theme.colors.muted,
      accent: theme.colors.accent,
    });
    webViewRef.current?.injectJavaScript(script);
  }, [readyTick, theme.colors.accent, theme.colors.background, theme.colors.muted, theme.colors.text]);

  useEffect(() => {
    if (readyTick <= 0 || oversized || errorMessage) return;
    const base64 = pdfBase64Ref.current;
    if (base64 === null) {
      // If the WebView recovered from process termination after the ref was freed, reload from cache/disk.
      if (lastLoadedPayloadRef.current === null && !loadingRef.current && !oversized && !errorMessage) {
        void loadSource();
      }
      return;
    }
    if (base64.length === 0) {
      pdfBase64Ref.current = null;
      setErrorMessage(tMobile(languageRef.current, 'mobile.media.pdfLoadFailed'));
      return;
    }
    const payloadKey = `${webViewInstanceKey}:${readyTick}:${localUri}:${pdfPayloadVersion}:${pdfPayloadLengthRef.current}`;
    if (lastLoadedPayloadRef.current === payloadKey) return;
    lastLoadedPayloadRef.current = payloadKey;
    cancelActiveTransfer();
    const transferId = ++pdfTransferIdRef.current;
    const chunks = splitPdfBase64Chunks(base64);
    const handle = schedulePdfChunkTransfer({
      transferId,
      chunks,
      sendCommand,
      isCancelled: () => !mountedRef.current || !webViewRef.current || pdfTransferIdRef.current !== transferId,
      onComplete: () => {
        if (pdfTransferIdRef.current === transferId) {
          activeTransferRef.current = null;
          pdfBase64Ref.current = null;
        }
      },
    });
    activeTransferRef.current = handle;
    return () => {
      if (activeTransferRef.current === handle) {
        activeTransferRef.current = null;
      }
      handle.cancel();
    };
  }, [
    cancelActiveTransfer,
    errorMessage,
    loadSource,
    localUri,
    oversized,
    pdfPayloadVersion,
    readyTick,
    sendCommand,
    webViewInstanceKey,
  ]);

  useEffect(() => {
    if (readyTick <= 0) return;
    sendCommand({ type: 'setHighlights', highlights: highlights ?? [] });
  }, [highlights, localUri, pdfPayloadVersion, readyTick, sendCommand, totalPages]);

  // Sync visibility to WebView (pausing hidden ResizeObserver reflows) and clear active selection/search on hide.
  useEffect(() => {
    if (readyTick > 0) {
      sendCommand({ type: 'setVisible', visible: active });
    }
    if (active) return;
    setSelectedQuote(null);
    setSearchOpen(false);
    setSearchQuery('');
    setSearchMatches(0);
    setActiveMatchIndex(-1);
    sendCommand({ type: 'clearSelection' });
    sendCommand({ type: 'search', query: '' });
  }, [active, readyTick, sendCommand]);

  // React ONLY to explicit programmatic jumps (`targetPageSeq`), never scroll-driven `targetPage` feedback.
  useEffect(() => {
    if (typeof targetPageSeq !== 'number' || targetPageSeq <= 0) {
      pendingJumpRef.current = null;
      return;
    }
    if (!active) return;
    if (targetPageSeq === lastHandledJumpSeqRef.current) return;
    if (totalPages <= 0) return;
    const desired = pendingJumpRef.current?.seq === targetPageSeq ? pendingJumpRef.current.page : targetPageRef.current;
    if (typeof desired !== 'number' || desired < 1) return;
    const clamped = Math.max(1, Math.min(totalPages, Math.floor(desired)));
    lastHandledJumpSeqRef.current = targetPageSeq;
    pendingJumpRef.current = null;
    pendingTargetPageRef.current = null;
    sendCommand({ type: 'goToPage', page: clamped });
  }, [active, sendCommand, targetPageSeq, totalPages]);

  const handleMessage = useCallback(
    (event: WebViewMessageEvent) => {
      const msg = parsePdfWebViewMessage(event.nativeEvent.data);
      if (!msg) return;
      if (msg.type === 'ready') {
        setReadyTick((tick) => tick + 1);
        return;
      }
      if (msg.type === 'status') {
        setPage(msg.page);
        setTotalPages(msg.pages);
        setHasStatus(true);
        setPasswordReason(null);
        const hasPendingJump = Boolean(pendingJumpRef.current || pendingTargetPageRef.current);
        if (!hasPendingJump || msg.pages <= 0) {
          onPageChangeRef.current?.(msg.page, msg.pages);
        }
        if (pendingTargetPageRef.current && msg.pages > 0) {
          const desired = Math.max(1, Math.min(msg.pages, pendingTargetPageRef.current));
          pendingTargetPageRef.current = null;
          if (desired !== msg.page) {
            sendCommand({ type: 'goToPage', page: desired });
          } else {
            onPageChangeRef.current?.(msg.page, msg.pages);
          }
        }
        return;
      }
      if (msg.type === 'password') {
        setPasswordReason(msg.reason);
        return;
      }
      if (msg.type === 'searchResult') {
        setSearchMatches(msg.matches);
        setActiveMatchIndex(msg.activeMatchIndex);
        return;
      }
      if (msg.type === 'selection') {
        setSelectedQuote(
          msg.text.trim().length >= 2 ? { text: msg.text, page: msg.page || 1, rects: msg.rects ?? [] } : null,
        );
        return;
      }
      if (msg.type === 'highlightTap') {
        onTapHighlightRef.current?.({ id: msg.id, page: msg.page });
        return;
      }
      if (msg.type === 'cmapRequest') {
        const reqId = msg.reqId;
        const filename = msg.filename;
        void loadPdfCMapBase64(filename)
          .then((base64) => {
            if (!mountedRef.current) return;
            if (base64) {
              sendCommand({ type: 'cmapResponse', reqId, base64 });
            } else {
              sendCommand({ type: 'cmapResponse', reqId, error: 'CMAP_NOT_FOUND' });
            }
          })
          .catch(() => {
            if (!mountedRef.current) return;
            sendCommand({ type: 'cmapResponse', reqId, error: 'CMAP_LOAD_FAILED' });
          });
        return;
      }
      if (msg.type === 'error') {
        setErrorMessage(msg.message || tMobile(language, 'mobile.media.pdfLoadFailed'));
      }
    },
    [language, sendCommand],
  );

  const handleProcessTerminated = useCallback(() => {
    cancelActiveTransfer();
    lastLoadedPayloadRef.current = null;
    setTotalPages(0);
    setHasStatus(false);
    setReadyTick(0);
  }, [cancelActiveTransfer]);

  const handleCrashFallback = useCallback(() => {
    setErrorMessage(tMobile(language, 'mobile.media.pdfLoadFailed'));
  }, [language]);

  const handleShareFallback = useCallback(async () => {
    if (sharing) return;
    setSharing(true);
    try {
      await shareFileSafely(localUri, {
        mimeType: 'application/pdf',
        dialogTitle: name,
      });
    } catch {
      // Best-effort share fallback.
    } finally {
      setSharing(false);
    }
  }, [localUri, name, sharing]);

  const handleSubmitPassword = useCallback(() => {
    const trimmed = passwordInput;
    if (!trimmed) return;
    sendCommand({ type: 'submitPassword', password: trimmed });
  }, [passwordInput, sendCommand]);

  const handleClearSelection = useCallback(() => {
    setSelectedQuote(null);
    sendCommand({ type: 'clearSelection' });
  }, [sendCommand]);

  const handleCopySelection = useCallback(() => {
    const sel = selectedQuote;
    if (!sel) return;
    handleClearSelection();
    void Clipboard.setStringAsync(sel.text)
      .then(() => {
        mobileToast.success(tMobile(language, 'common.action.copied'));
      })
      .catch(() => {
        // Ignore clipboard errors in restricted contexts.
      });
  }, [handleClearSelection, language, selectedQuote]);

  const handleSubmitSearch = useCallback(
    (nextQuery: string) => {
      setSearchQuery(nextQuery);
      sendCommand({ type: 'search', query: nextQuery });
    },
    [sendCommand],
  );

  if (loading && !html) {
    return (
      <View style={[styles.centerState, { backgroundColor: theme.colors.background }]}>
        <ActivityIndicator size="small" color={theme.colors.accent} />
        <Text style={{ color: theme.colors.muted, fontSize: 13, marginTop: 10 }}>
          {tMobile(language, 'mobile.media.pdfLoading')}
        </Text>
      </View>
    );
  }

  if (oversized || errorMessage || !html) {
    return (
      <View style={[styles.centerState, { backgroundColor: theme.colors.background }]}>
        <Reicon
          name={oversized ? 'filePdf' : 'alertCircle'}
          color={oversized ? theme.colors.muted : theme.colors.danger}
          size={30}
          boxSize={42}
        />
        <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '600', marginTop: 10, textAlign: 'center' }}>
          {name}
        </Text>
        <Text style={{ color: theme.colors.muted, fontSize: 13, marginTop: 6, textAlign: 'center', lineHeight: 19 }}>
          {oversized
            ? tMobile(language, 'mobile.media.pdfTooLarge')
            : (errorMessage ?? tMobile(language, 'mobile.media.pdfLoadFailed'))}
        </Text>
        <View style={styles.fallbackActions}>
          {!oversized ? (
            <Pressable
              onPress={() => {
                setReadyTick(0);
                setWebViewKey((k) => k + 1);
                void loadSource();
              }}
              style={[styles.pillBtn, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
            >
              <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '600' }}>
                {tMobile(language, 'common.action.retry')}
              </Text>
            </Pressable>
          ) : null}
          <Pressable
            disabled={sharing}
            onPress={() => void handleShareFallback()}
            style={[styles.pillBtn, { backgroundColor: theme.colors.ctaNeutral, borderColor: theme.colors.ctaNeutral }]}
          >
            <Text style={{ color: theme.colors.onCtaNeutral, fontSize: 13, fontWeight: '600' }}>
              {tMobile(language, 'mobile.workspace.share')}
            </Text>
          </Pressable>
        </View>
      </View>
    );
  }

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      {passwordReason ? (
        <View
          style={[
            styles.passwordBanner,
            { backgroundColor: theme.colors.surfaceL2, borderBottomColor: theme.colors.border },
          ]}
        >
          <View style={styles.passwordHeader}>
            <Reicon name="lock" color={theme.colors.textSecondary} size={15} boxSize={18} />
            <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '600', flex: 1 }}>
              {passwordReason === 'incorrect'
                ? tMobile(language, 'mobile.media.pdfIncorrectPassword')
                : tMobile(language, 'mobile.media.pdfPasswordRequired')}
            </Text>
          </View>
          <View style={styles.passwordRow}>
            <TextInput
              value={passwordInput}
              onChangeText={setPasswordInput}
              secureTextEntry
              placeholder={tMobile(language, 'mobile.media.pdfPasswordPlaceholder')}
              placeholderTextColor={theme.colors.muted}
              returnKeyType="done"
              onSubmitEditing={handleSubmitPassword}
              style={[
                styles.passwordInput,
                {
                  color: theme.colors.text,
                  backgroundColor: theme.colors.surface,
                  borderColor: theme.colors.fieldBorder,
                },
              ]}
            />
            <Pressable
              onPress={handleSubmitPassword}
              style={[styles.unlockBtn, { backgroundColor: theme.colors.ctaNeutral }]}
            >
              <Text style={{ color: theme.colors.onCtaNeutral, fontSize: 13, fontWeight: '600' }}>
                {tMobile(language, 'mobile.media.pdfUnlock')}
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {!compact && searchOpen ? (
        <View
          style={[
            styles.searchBar,
            { backgroundColor: theme.colors.surfaceL2, borderBottomColor: theme.colors.border },
          ]}
        >
          <Reicon name="search" color={theme.colors.muted} size={15} boxSize={18} />
          <TextInput
            value={searchQuery}
            onChangeText={handleSubmitSearch}
            placeholder={tMobile(language, 'mobile.media.pdfSearchPlaceholder')}
            placeholderTextColor={theme.colors.muted}
            returnKeyType="search"
            autoFocus
            style={[styles.searchInput, { color: theme.colors.text }]}
          />
          {searchQuery.trim().length > 0 ? (
            <Text style={{ color: theme.colors.muted, fontSize: 12, fontVariant: ['tabular-nums'] }}>
              {searchMatches > 0 ? `${activeMatchIndex + 1}/${searchMatches}` : '0/0'}
            </Text>
          ) : null}
          {searchMatches > 1 ? (
            <>
              <Pressable
                onPress={() => sendCommand({ type: 'stepSearch', delta: -1 })}
                hitSlop={8}
                style={styles.toolbarIconBtn}
              >
                <Reicon name="chevronUp" color={theme.colors.textSecondary} size={15} boxSize={18} />
              </Pressable>
              <Pressable
                onPress={() => sendCommand({ type: 'stepSearch', delta: 1 })}
                hitSlop={8}
                style={styles.toolbarIconBtn}
              >
                <Reicon name="chevronDown" color={theme.colors.textSecondary} size={15} boxSize={18} />
              </Pressable>
            </>
          ) : null}
          <Pressable
            onPress={() => {
              setSearchOpen(false);
              handleSubmitSearch('');
            }}
            hitSlop={8}
            style={styles.toolbarIconBtn}
          >
            <Reicon name="x" color={theme.colors.muted} size={15} boxSize={18} />
          </Pressable>
        </View>
      ) : null}

      <View style={styles.webViewWrap}>
        <SandboxedWebView
          key={webViewInstanceKey}
          ref={webViewRef}
          slotPriority={slotPriority}
          language={language}
          maxAutoRemounts={MAX_WEBVIEW_CRASH_RECOVERIES}
          originWhitelist={['about:blank', 'data:*']}
          source={{ html }}
          javaScriptEnabled
          domStorageEnabled={false}
          mixedContentMode="never"
          allowFileAccess={false}
          onShouldStartLoadWithRequest={(req) => isPdfWebViewNavigationAllowed(req.url)}
          onLoadEnd={() => {
            if (!hasStatus) {
              sendCommand({ type: 'ping' });
            }
          }}
          onMessage={handleMessage}
          onSlotAvailabilityChange={setSlotAvailable}
          onSlotReleased={handleProcessTerminated}
          onRenderProcessGone={handleProcessTerminated}
          onContentProcessDidTerminate={handleProcessTerminated}
          onCrashFallback={handleCrashFallback}
          style={{ flex: 1, backgroundColor: theme.colors.background }}
        />

        {loading || (slotAvailable && !hasStatus && !passwordReason) ? (
          <View
            pointerEvents="none"
            style={[StyleSheet.absoluteFill, styles.centerState, { backgroundColor: theme.colors.background }]}
          >
            <ActivityIndicator size="small" color={theme.colors.accent} />
            <Text style={{ color: theme.colors.muted, fontSize: 13, marginTop: 10 }}>
              {tMobile(language, 'mobile.media.pdfLoading')}
            </Text>
          </View>
        ) : null}

        {compact && onExpandFullscreen ? (
          <View style={styles.compactOverlay} pointerEvents="box-none">
            {totalPages > 0 ? (
              <View
                style={[
                  styles.compactPill,
                  { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.border },
                ]}
              >
                <Text style={{ color: theme.colors.textSecondary, fontSize: 11.5, fontVariant: ['tabular-nums'] }}>
                  {page} / {totalPages}
                </Text>
              </View>
            ) : null}
            <Pressable
              onPress={onExpandFullscreen}
              hitSlop={8}
              accessibilityLabel={tMobile(language, 'mobile.media.expandFullscreen')}
              style={[
                styles.compactExpandBtn,
                { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.border },
              ]}
            >
              <Reicon name="maximize" color={theme.colors.text} size={14} boxSize={18} />
            </Pressable>
          </View>
        ) : null}
      </View>

      {!compact && selectedQuote ? (
        <View
          style={[
            styles.selectionActionBar,
            {
              backgroundColor: theme.colors.surfaceL3,
              borderTopColor: theme.colors.border,
            },
          ]}
        >
          <Pressable
            onPress={handleCopySelection}
            style={[styles.selectionChip, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}
          >
            <Reicon name="copy" color={theme.colors.text} size={13} boxSize={16} />
            <Text style={[styles.selectionChipText, { color: theme.colors.text }]}>
              {tMobile(language, 'common.action.copy')}
            </Text>
          </Pressable>
          {onClipSelection ? (
            <Pressable
              onPress={() => {
                const cur = selectedQuote;
                handleClearSelection();
                onClipSelection({ page: cur.page, quote: cur.text });
              }}
              style={[
                styles.selectionChip,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface },
              ]}
            >
              <Reicon name="edit" color={theme.colors.text} size={13} boxSize={16} />
              <Text style={[styles.selectionChipText, { color: theme.colors.text }]}>
                {tMobile(language, 'mobile.projects.pdfClipToNotes')}
              </Text>
            </Pressable>
          ) : null}
          {onHighlightSelection && selectedQuote.rects.length > 0 ? (
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 4 }}>
              {(
                [
                  ['amber', MOBILE_PDF_HIGHLIGHT_TOKENS.swatches.amber],
                  ['coral', MOBILE_PDF_HIGHLIGHT_TOKENS.swatches.coral],
                  ['sage', MOBILE_PDF_HIGHLIGHT_TOKENS.swatches.sage],
                  ['sky', MOBILE_PDF_HIGHLIGHT_TOKENS.swatches.sky],
                  ['lavender', MOBILE_PDF_HIGHLIGHT_TOKENS.swatches.lavender],
                ] as const
              ).map(([color, hex]) => (
                <Pressable
                  key={color}
                  onPress={() => {
                    const cur = selectedQuote;
                    handleClearSelection();
                    onHighlightSelection({ page: cur.page, quote: cur.text, rects: cur.rects, color });
                  }}
                  accessibilityLabel={color}
                  style={{
                    width: 18,
                    height: 18,
                    borderRadius: 9,
                    backgroundColor: hex,
                    borderWidth: 1,
                    borderColor: MOBILE_PDF_HIGHLIGHT_TOKENS.swatchBorder,
                  }}
                />
              ))}
            </View>
          ) : null}
          {onAskSelection ? (
            <Pressable
              onPress={() => {
                const cur = selectedQuote;
                handleClearSelection();
                onAskSelection({ page: cur.page, quote: cur.text });
              }}
              style={[
                styles.selectionChip,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface },
              ]}
            >
              <Reicon name="messageSquare" color={theme.colors.text} size={13} boxSize={16} />
              <Text style={[styles.selectionChipText, { color: theme.colors.text }]}>
                {tMobile(language, 'mobile.projects.aiAskSelection')}
              </Text>
            </Pressable>
          ) : null}
          <Pressable onPress={handleClearSelection} hitSlop={8} style={styles.selectionCloseBtn}>
            <Reicon name="x" color={theme.colors.muted} size={14} boxSize={18} />
          </Pressable>
        </View>
      ) : null}

      {!compact && totalPages > 0 ? (
        <View
          style={[
            styles.bottomToolbar,
            {
              backgroundColor: theme.colors.surfaceL2,
              borderTopColor: theme.colors.border,
              paddingBottom: Math.max(8, bottomInset),
            },
          ]}
        >
          <View style={styles.navGroup}>
            <Pressable
              disabled={page <= 1}
              onPress={() => sendCommand({ type: 'goToPage', page: Math.max(1, page - 1) })}
              hitSlop={8}
              style={[styles.toolbarIconBtn, page <= 1 && styles.disabledBtn]}
            >
              <Reicon name="chevronUp" color={theme.colors.text} size={16} boxSize={20} />
            </Pressable>
            <Text style={[styles.pageCounter, { color: theme.colors.text }]}>
              {page} / {totalPages}
            </Text>
            <Pressable
              disabled={page >= totalPages}
              onPress={() => sendCommand({ type: 'goToPage', page: Math.min(totalPages, page + 1) })}
              hitSlop={8}
              style={[styles.toolbarIconBtn, page >= totalPages && styles.disabledBtn]}
            >
              <Reicon name="chevronDown" color={theme.colors.text} size={16} boxSize={20} />
            </Pressable>
          </View>

          <View style={styles.navGroup}>
            {onExpandFullscreen ? (
              <Pressable
                onPress={onExpandFullscreen}
                hitSlop={8}
                accessibilityLabel={tMobile(language, 'mobile.media.expandFullscreen')}
                style={styles.searchToggleBtn}
              >
                <Reicon name="maximize" color={theme.colors.textSecondary} size={15} boxSize={19} />
              </Pressable>
            ) : null}
            <Pressable
              onPress={() => {
                if (searchOpen) {
                  setSearchOpen(false);
                  handleSubmitSearch('');
                } else {
                  setSearchOpen(true);
                }
              }}
              hitSlop={8}
              accessibilityLabel={tMobile(language, 'mobile.media.pdfSearchPlaceholder')}
              style={[
                styles.searchToggleBtn,
                {
                  backgroundColor: searchOpen ? theme.colors.selected : 'transparent',
                },
              ]}
            >
              <Reicon
                name="search"
                color={searchOpen ? theme.colors.accent : theme.colors.textSecondary}
                size={16}
                boxSize={20}
              />
            </Pressable>
          </View>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  webViewWrap: {
    flex: 1,
    position: 'relative',
  },
  centerState: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 28,
  },
  fallbackActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginTop: 16,
  },
  pillBtn: {
    paddingHorizontal: 16,
    paddingVertical: 9,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  passwordBanner: {
    paddingHorizontal: 14,
    paddingVertical: 10,
    gap: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  passwordHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  passwordRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  passwordInput: {
    flex: 1,
    height: 36,
    paddingHorizontal: 10,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    fontSize: 13.5,
  },
  unlockBtn: {
    height: 36,
    paddingHorizontal: 14,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  searchBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  searchInput: {
    flex: 1,
    height: 32,
    fontSize: 13.5,
    paddingVertical: 0,
  },
  bottomToolbar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  navGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  toolbarIconBtn: {
    width: 32,
    height: 32,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  disabledBtn: {
    opacity: 0.35,
  },
  pageCounter: {
    fontSize: 13,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
    minWidth: 52,
    textAlign: 'center',
  },
  searchToggleBtn: {
    width: 34,
    height: 34,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  selectionActionBar: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  selectionChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  selectionChipText: {
    fontSize: 12,
    fontWeight: '500',
  },
  selectionCloseBtn: {
    marginLeft: 'auto',
    width: 28,
    height: 28,
    alignItems: 'center',
    justifyContent: 'center',
  },
  compactOverlay: {
    position: 'absolute',
    right: 10,
    bottom: 10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  compactPill: {
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  compactExpandBtn: {
    width: 32,
    height: 32,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
