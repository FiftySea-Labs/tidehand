import type React from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useReliableWindowDimensions } from '../ResponsiveLayout';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import type { SelectableCommand, SelectableMenuActionEvent, SelectableSelectionEvent } from 'tidehand-selectable-text';
import { openMobileExternalLink } from '../../features/bots/mobileExternalLink';
import { normalizeSelectedExcerpt, sanitizeSelectedText } from '../../features/selection/sanitizeSelectedText';
import {
  buildMobileSelectionActionPlan,
  type MobileSelectionActionId,
} from '../../features/selection/selectionActionPlan';
import {
  projectTextToSelectableSegments,
  selectableSegmentsToPlainText,
} from '../../features/selection/selectableDocumentProjection';
import { shareFileSafely } from '../../features/media/safeSharing';
import { mobileToast } from '../toast';
import { NativeSelectableDocumentView } from '../selection/NativeSelectableDocumentView';
import { SelectionActionDock } from '../selection/SelectionActionDock';
import type { DeferredHtmlAssetDescriptor, SkippedHtmlAssetInfo } from '@tidehand/remote-protocol';
import { SandboxedWebView, type SandboxedWebViewHandle } from './SandboxedWebView';
import { useMobileHtmlDeferredAssets } from '../../features/projects/useMobileHtmlDeferredAssets';
import { useHostSessionStore } from '../../stores/remoteStores';
import {
  buildMobileArtifactThemeCss,
  buildSandboxedArtifactHtml,
  isArtifactNavigationAllowed,
} from '../../features/attention/attentionStore';
import type { ArtifactPreviewKind } from '../../features/media/binaryUtils';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { AdaptiveSheetModal } from '../AdaptiveSheetFrame';
import { Reicon } from '../Reicon';
import { useRetainedModalValue } from '../SafeModal';
import { HighlightedCodeText } from './HighlightedCodeText';
import { MobileImageLightbox, type MobileGalleryImageItem } from './MobileImageLightbox';
import { MobilePdfPreview } from './MobilePdfPreview';
import {
  MobileAudioPreviewBody,
  MobileLineNumberedCodeBody,
  MobileRichDocPreviewBody,
  type MobileRichDocxData,
  type MobileRichEpubData,
  type MobileRichPptxData,
  type MobileRichSheetData,
} from './MobileRichDocPreviewBody';
import { MobileVideoPlayer } from './MobileVideoPlayer';

export interface MobileArtifactPreviewPayload {
  name: string;
  mimeType: string;
  kind: ArtifactPreviewKind;
  displayPath?: string;
  sourceTag?: string;
  truncated?: boolean;
  lineStart?: number;
  lineEnd?: number;
  text?: string;
  renderedHtml?: string;
  localUri?: string;
  scopeKey?: string;
  deferredAssets?: DeferredHtmlAssetDescriptor[];
  skippedAssets?: SkippedHtmlAssetInfo[];
  optimizedAssetCount?: number;
  onDownloadDeferredAsset?: (
    relPath: string,
    onProgress: (percent: number) => void,
    cacheHint?: { sha256?: string; fileName?: string; signal?: AbortSignal },
  ) => Promise<{ localUri: string; base64?: string }>;
  caption?: string;
  width?: number;
  height?: number;
  isPreview?: boolean;
  isTranscoded?: boolean;
  originalBytes?: number;
  resolveOriginalUri?: () => Promise<string | undefined>;
  gallery?: MobileGalleryImageItem[];
  initialIndex?: number;
  sheet?: MobileRichSheetData;
  onSelectSheet?: (sheet: string) => void;
  docx?: MobileRichDocxData;
  pptx?: MobileRichPptxData;
  epub?: MobileRichEpubData;
  onSelectChapter?: (chapter: number) => void;
  confirmDownload?: { bytes: number; onConfirm: () => void };
  tooLargeNotice?: string;
  onCopyPath?: () => void;
  onRefresh?: () => void;
  onDownloadAndShare?: () => void;
  /** Immediate loading state while preparing/downloading remote media over Relay/LAN. */
  loading?: boolean;
  downloadPhase?: 'preparing' | 'downloading';
  downloadPercent?: number;
  downloadedBytes?: number;
  totalBytes?: number;
  errorText?: string;
  onCancel?: () => void;
  onRetry?: () => void;
}

function formatByteCount(bytes?: number): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function isMarkdownArtifact(payload: MobileArtifactPreviewPayload): boolean {
  const mime = (payload.mimeType || '').toLowerCase();
  const name = (payload.name || '').toLowerCase();
  return mime === 'text/markdown' || /\.(md|markdown)$/i.test(name);
}

function isSvgArtifact(payload: MobileArtifactPreviewPayload): boolean {
  const mime = (payload.mimeType || '').toLowerCase();
  const name = (payload.name || '').toLowerCase();
  return mime === 'image/svg+xml' || /\.svg$/i.test(name);
}

function inferCodeLanguage(name: string, mimeType: string): string {
  const lower = (name || '').toLowerCase();
  const ext = lower.includes('.') ? lower.slice(lower.lastIndexOf('.') + 1) : '';
  const byExt: Record<string, string> = {
    ts: 'ts',
    tsx: 'tsx',
    js: 'js',
    jsx: 'jsx',
    mjs: 'js',
    cjs: 'js',
    json: 'json',
    jsonl: 'json',
    py: 'python',
    sh: 'bash',
    zsh: 'bash',
    bash: 'bash',
    yaml: 'yaml',
    yml: 'yaml',
    toml: 'toml',
    sql: 'sql',
    css: 'css',
    scss: 'css',
    html: 'html',
    htm: 'html',
    xml: 'xml',
    svg: 'xml',
    go: 'go',
    rs: 'rust',
    java: 'java',
    kt: 'kotlin',
    swift: 'swift',
    csv: 'csv',
    tsv: 'csv',
    md: 'markdown',
  };
  if (ext && byExt[ext]) return byExt[ext]!;
  if (mimeType.toLowerCase().includes('json')) return 'json';
  return 'text';
}

/**
 * Leaf multi-format media & artifact preview modal (no dependency on `RichMessageContent`).
 * Accepts an optional `renderMarkdown` slot used by `ArtifactPreviewModal` to keep the
 * component import graph strictly acyclic.
 *
 * Delegates image previews directly to `MobileImageLightbox` (pinch-zoom, swipe-to-dismiss,
 * multi-image gallery), PDFs to zero-egress `MobilePdfPreview` (Android + iOS), and videos
 * to `MobileVideoPlayer`.
 */
const EMPTY_DEFERRED_ASSETS: readonly DeferredHtmlAssetDescriptor[] = [];

export function SimpleMediaPreviewModal(props: {
  payload: MobileArtifactPreviewPayload | null;
  language: MobileLanguage;
  onClose: () => void;
  renderMarkdown?: (text: string, language: MobileLanguage) => React.ReactNode;
}) {
  const { theme } = useMobileTheme();
  const [sharing, setSharing] = useState(false);
  const [shareNote, setShareNote] = useState<string | null>(null);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [viewMode, setViewMode] = useState<'preview' | 'source' | 'select'>('preview');
  const [selectedText, setSelectedText] = useState('');
  const [selectionCommand, setSelectionCommand] = useState<SelectableCommand | null>(null);
  const selectionCommandSeqRef = useRef(0);
  const [payload, clearRetainedPayload] = useRetainedModalValue(props.payload);
  const sheetWasVisibleRef = useRef(false);
  const [waitingSheetDismissForLightbox, setWaitingSheetDismissForLightbox] = useState(false);
  const htmlWebViewRef = useRef<SandboxedWebViewHandle | null>(null);
  const [htmlReadyState, setHtmlReadyState] = useState<{ key: string; tick: number }>({ key: '', tick: 0 });

  useEffect(() => {
    setViewMode('preview');
    setShareNote(null);
    setMoreMenuOpen(false);
    setSelectedText('');
    setSelectionCommand(null);
    setHtmlReadyState({ key: '', tick: 0 });
  }, [props.payload?.localUri, props.payload?.name, props.payload?.kind]);

  const activeHostId = useHostSessionStore((s) => s.activeHost?.hostId ?? 'default');
  const aclPrincipal = useHostSessionStore((s) => s.effectiveAcl?.principalId ?? 'owner');
  const aclVersion = useHostSessionStore((s) => s.effectiveAcl?.aclVersion ?? 0);
  const activeHtmlDeferred = useMemo(
    () =>
      payload?.kind === 'html' && payload.deferredAssets && payload.deferredAssets.length > 0
        ? payload.deferredAssets
        : EMPTY_DEFERRED_ASSETS,
    [payload?.deferredAssets, payload?.kind],
  );
  const hasHtmlDeferred = activeHtmlDeferred.length > 0;
  const htmlWebViewKey = `${activeHostId}:${aclPrincipal}:v${aclVersion}:${payload?.scopeKey ?? ''}:${payload?.displayPath ?? payload?.name ?? ''}:${hasHtmlDeferred ? 'def' : 'in'}`;
  const isHtmlPreviewActive = Boolean(props.payload && viewMode === 'preview');
  const effectiveHtmlReadyTick = isHtmlPreviewActive && htmlReadyState.key === htmlWebViewKey ? htmlReadyState.tick : 0;

  const htmlHydration = useMobileHtmlDeferredAssets({
    scopeKey: htmlWebViewKey,
    deferredAssets: isHtmlPreviewActive ? activeHtmlDeferred : EMPTY_DEFERRED_ASSETS,
    isOnline: true,
    readyTick: effectiveHtmlReadyTick,
    webViewRef: htmlWebViewRef,
    onDownloadAsset: payload?.onDownloadDeferredAsset,
  });

  const { width: windowWidth } = useReliableWindowDimensions();
  const isCompactHeader = windowWidth < 600;
  const themeCss = useMemo(() => buildMobileArtifactThemeCss(theme), [theme]);
  const isMd = payload ? isMarkdownArtifact(payload) && Boolean(props.renderMarkdown) : false;
  const isSvg = payload ? isSvgArtifact(payload) : false;
  const canToggleSource = Boolean(payload && payload.text !== undefined && (payload.kind === 'html' || isMd || isSvg));
  const canSelectText = Boolean(
    payload &&
      !payload.loading &&
      !payload.errorText &&
      typeof payload.text === 'string' &&
      payload.text.trim().length > 0,
  );
  const hasMoreMenu = Boolean(
    payload && (payload.onCopyPath || payload.onRefresh || payload.onDownloadAndShare || payload.text),
  );
  // On compact phone widths, fold "Select text" into the overflow menu when a Source/Preview toggle
  // is already in the header so filenames keep generous breathing room without premature truncation.
  const foldSelectIntoMore =
    isCompactHeader && canSelectText && canToggleSource && hasMoreMenu && viewMode !== 'select';
  const codeLang = payload ? inferCodeLanguage(payload.name, payload.mimeType) : 'text';
  const selectSegments = useMemo(
    () =>
      viewMode === 'select' && payload?.text
        ? projectTextToSelectableSegments(payload.text, { mode: isMd ? 'markdown' : 'code' })
        : [],
    [isMd, payload?.text, viewMode],
  );
  const selectPlainFull = useMemo(() => selectableSegmentsToPlainText(selectSegments), [selectSegments]);
  const selectPlan = useMemo(
    () => buildMobileSelectionActionPlan({ surface: 'artifact_preview' }, props.language),
    [props.language],
  );

  const handleSelectAction = async (action: MobileSelectionActionId, rawExcerpt: string) => {
    const excerpt = normalizeSelectedExcerpt(rawExcerpt);
    if (!excerpt) return;
    if (action === 'copy') {
      await Clipboard.setStringAsync(excerpt).catch(() => {});
      if (Platform.OS === 'ios') void Haptics.selectionAsync().catch(() => {});
      mobileToast.success(tMobile(props.language, 'mobile.bots.selectionCopied'));
    } else if (action === 'share') {
      await Share.share(payload?.name ? { message: excerpt, title: payload.name } : { message: excerpt }).catch(
        () => {},
      );
    }
  };

  const lightboxItems = useMemo<MobileGalleryImageItem[]>(() => {
    if (props.payload?.kind !== 'image') return [];
    if (props.payload.gallery && props.payload.gallery.length > 0) {
      return props.payload.gallery;
    }
    if (!props.payload.localUri && !props.payload.text) return [];
    return [
      {
        id: props.payload.localUri || props.payload.name,
        name: props.payload.name,
        mimeType: props.payload.mimeType || 'image/jpeg',
        uri: props.payload.localUri,
        caption: props.payload.caption,
        width: props.payload.width,
        height: props.payload.height,
        isPreview: props.payload.isPreview,
        originalBytes: props.payload.originalBytes,
        resolveOriginalUri: props.payload.resolveOriginalUri,
        svgText: isSvgArtifact(props.payload) ? props.payload.text : undefined,
      },
    ];
  }, [props.payload]);

  const delegateToImageLightbox = Boolean(props.payload && props.payload.kind === 'image' && lightboxItems.length > 0);
  const sheetVisible = Boolean(props.payload) && !delegateToImageLightbox;

  // Prevent iOS same-frame dual-Modal collision when an uncached image finishes downloading
  // inside AdaptiveSheetModal and hands off to MobileImageLightbox.
  useEffect(() => {
    if (sheetVisible) {
      sheetWasVisibleRef.current = true;
      setWaitingSheetDismissForLightbox(false);
      return;
    }
    if (delegateToImageLightbox && sheetWasVisibleRef.current) {
      setWaitingSheetDismissForLightbox(true);
      const fallback = setTimeout(() => {
        sheetWasVisibleRef.current = false;
        setWaitingSheetDismissForLightbox(false);
      }, 650);
      return () => clearTimeout(fallback);
    }
    sheetWasVisibleRef.current = false;
    setWaitingSheetDismissForLightbox(false);
  }, [delegateToImageLightbox, sheetVisible]);

  const lightboxVisible = delegateToImageLightbox && !waitingSheetDismissForLightbox;

  async function handleShare() {
    if (!payload?.localUri || sharing) return;
    setSharing(true);
    setShareNote(null);
    try {
      const result = await shareFileSafely(payload.localUri, {
        mimeType: payload.mimeType || undefined,
        dialogTitle: payload.name,
      });
      if (!result.ok) {
        if (result.reason === 'unavailable') {
          setShareNote(tMobile(props.language, 'mobile.workspace.systemSharingIsUnavailableOn'));
        } else if (result.reason !== 'busy') {
          setShareNote(tMobile(props.language, 'mobile.workspace.couldNotOpenShareSheet'));
        }
      }
    } finally {
      setSharing(false);
    }
  }

  const handleClose = () => {
    if (props.payload?.loading && props.payload.onCancel) {
      props.payload.onCancel();
    }
    props.onClose();
  };

  const progressLabel = useMemo(() => {
    if (!payload?.loading) return '';
    if (payload.downloadPhase === 'preparing') {
      return payload.kind === 'video'
        ? tMobile(props.language, 'mobile.media.videoPreparing')
        : tMobile(props.language, 'mobile.media.downloadingFile');
    }
    const pct =
      typeof payload.downloadPercent === 'number' && Number.isFinite(payload.downloadPercent)
        ? Math.max(0, Math.min(100, Math.round(payload.downloadPercent)))
        : undefined;
    if (pct !== undefined && payload.totalBytes && payload.totalBytes > 0) {
      return tMobile(props.language, 'mobile.media.downloadingProgressBytes', {
        percent: String(pct),
        downloaded: formatByteCount(payload.downloadedBytes ?? 0) || '0 KB',
        total: formatByteCount(payload.totalBytes),
      });
    }
    if (pct !== undefined) {
      return tMobile(props.language, 'mobile.media.downloadingPercent', { percent: String(pct) });
    }
    return tMobile(props.language, 'mobile.media.downloadingFile');
  }, [
    payload?.downloadPercent,
    payload?.downloadPhase,
    payload?.downloadedBytes,
    payload?.kind,
    payload?.loading,
    payload?.totalBytes,
    props.language,
  ]);

  return (
    <>
      <MobileImageLightbox
        visible={lightboxVisible}
        items={lightboxItems}
        initialIndex={props.payload?.initialIndex ?? 0}
        language={props.language}
        onClose={handleClose}
      />
      <AdaptiveSheetModal
        visible={sheetVisible}
        onClose={handleClose}
        onDismiss={() => {
          sheetWasVisibleRef.current = false;
          setWaitingSheetDismissForLightbox(false);
          clearRetainedPayload();
        }}
        showIosGrabber
        maxWidth={860}
      >
        <View style={[styles.header, { borderBottomColor: theme.colors.border }]}>
          <Pressable
            onPress={handleClose}
            hitSlop={12}
            style={styles.iconBtn}
            accessibilityRole="button"
            accessibilityLabel={tMobile(props.language, 'common.action.close')}
            testID="artifactPreview.close"
          >
            <Reicon name="x" color={theme.colors.text} size={18} />
          </Pressable>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text style={{ color: theme.colors.text, fontSize: 15.5, fontWeight: '600' }} numberOfLines={1}>
              {payload?.name ?? ''}
            </Text>
            {payload?.sourceTag || payload?.displayPath ? (
              <Text style={{ color: theme.colors.muted, fontSize: 11.5 }} numberOfLines={1}>
                {[
                  payload?.sourceTag,
                  payload?.displayPath && payload.displayPath !== payload.name ? payload.displayPath : null,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </Text>
            ) : null}
          </View>
          {canSelectText && !foldSelectIntoMore ? (
            <Pressable
              onPress={() => {
                setSelectedText('');
                setViewMode((m) => (m === 'select' ? 'preview' : 'select'));
              }}
              style={[styles.shareBtn, { backgroundColor: theme.colors.quiet, borderRadius: theme.radius.pill }]}
              testID="artifactPreview.toggleSelectText"
            >
              <Text style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '600' }}>
                {viewMode === 'select'
                  ? tMobile(props.language, 'common.action.done')
                  : tMobile(props.language, 'mobile.bots.selectText')}
              </Text>
            </Pressable>
          ) : null}
          {canToggleSource && viewMode !== 'select' ? (
            <Pressable
              onPress={() => setViewMode((m) => (m === 'preview' ? 'source' : 'preview'))}
              style={[styles.shareBtn, { backgroundColor: theme.colors.quiet, borderRadius: theme.radius.pill }]}
            >
              <Text style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '600' }}>
                {viewMode === 'preview'
                  ? tMobile(props.language, 'mobile.inbox.source')
                  : tMobile(props.language, 'mobile.inbox.preview')}
              </Text>
            </Pressable>
          ) : null}
          {payload?.localUri?.startsWith('file://') ? (
            <Pressable
              disabled={sharing}
              onPress={() => void handleShare()}
              style={[styles.shareBtn, { backgroundColor: theme.colors.quiet, borderRadius: theme.radius.pill }]}
            >
              <Text style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '600' }}>
                {tMobile(props.language, 'mobile.workspace.share')}
              </Text>
            </Pressable>
          ) : null}
          {hasMoreMenu ? (
            <Pressable
              onPress={() => setMoreMenuOpen((v) => !v)}
              hitSlop={10}
              style={styles.iconBtn}
              accessibilityRole="button"
              accessibilityLabel={tMobile(props.language, 'common.action.moreActions')}
              testID="artifactPreview.moreActions"
            >
              <Reicon name="moreHorizontal" color={theme.colors.text} size={18} />
            </Pressable>
          ) : null}
        </View>

        {moreMenuOpen && payload ? (
          <View
            style={[
              styles.moreMenuBar,
              { backgroundColor: theme.colors.surfaceL2, borderBottomColor: theme.colors.border },
            ]}
          >
            {foldSelectIntoMore ? (
              <Pressable
                onPress={() => {
                  setMoreMenuOpen(false);
                  setSelectedText('');
                  setViewMode('select');
                }}
                style={[styles.moreMenuChip, { backgroundColor: theme.colors.quiet }]}
                testID="artifactPreview.moreSelectText"
              >
                <Text style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '500' }}>
                  {tMobile(props.language, 'mobile.bots.selectText')}
                </Text>
              </Pressable>
            ) : null}
            {payload.onCopyPath ? (
              <Pressable
                onPress={() => {
                  setMoreMenuOpen(false);
                  payload.onCopyPath?.();
                }}
                style={[styles.moreMenuChip, { backgroundColor: theme.colors.quiet }]}
              >
                <Text style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '500' }}>
                  {tMobile(props.language, 'mobile.workspace.copyPath')}
                </Text>
              </Pressable>
            ) : null}
            {payload.text ? (
              <Pressable
                onPress={() => {
                  setMoreMenuOpen(false);
                  void Clipboard.setStringAsync(payload.text ?? '').then(() => {
                    mobileToast.success(tMobile(props.language, 'common.action.copied'));
                  });
                }}
                style={[styles.moreMenuChip, { backgroundColor: theme.colors.quiet }]}
              >
                <Text style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '500' }}>
                  {tMobile(props.language, 'mobile.workspace.copyAll')}
                </Text>
              </Pressable>
            ) : null}
            {payload.onDownloadAndShare ? (
              <Pressable
                onPress={() => {
                  setMoreMenuOpen(false);
                  payload.onDownloadAndShare?.();
                }}
                style={[styles.moreMenuChip, { backgroundColor: theme.colors.quiet }]}
              >
                <Text style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '500' }}>
                  {tMobile(props.language, 'mobile.workspace.downloadAndShareOriginal')}
                </Text>
              </Pressable>
            ) : null}
            {payload.onRefresh ? (
              <Pressable
                onPress={() => {
                  setMoreMenuOpen(false);
                  payload.onRefresh?.();
                }}
                style={[styles.moreMenuChip, { backgroundColor: theme.colors.quiet }]}
              >
                <Text style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '500' }}>
                  {tMobile(props.language, 'mobile.workspace.refresh')}
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {shareNote ? (
          <View style={[styles.noticeBar, { backgroundColor: theme.colors.quiet }]}>
            <Text style={{ color: theme.colors.textSecondary, fontSize: 12 }}>{shareNote}</Text>
          </View>
        ) : null}

        {!payload ? null : payload.loading ? (
          <View style={[styles.loadingStage, { backgroundColor: theme.colors.surface }]}>
            <View
              style={[
                styles.loadingCard,
                { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.border },
              ]}
            >
              <ActivityIndicator size="small" color={theme.colors.accent} />
              <Text
                style={{ color: theme.colors.text, fontSize: 14.5, fontWeight: '600', textAlign: 'center' }}
                numberOfLines={2}
              >
                {payload.name}
              </Text>
              <Text
                style={{
                  color: theme.colors.muted,
                  fontSize: 13,
                  fontVariant: ['tabular-nums'],
                  textAlign: 'center',
                }}
              >
                {progressLabel}
              </Text>
              {payload.downloadPhase === 'downloading' && typeof payload.downloadPercent === 'number' ? (
                <View style={[styles.progressTrack, { backgroundColor: theme.colors.border }]}>
                  <View
                    style={[
                      styles.progressFill,
                      {
                        backgroundColor: theme.colors.accent,
                        width: `${Math.max(4, Math.min(100, Math.round(payload.downloadPercent)))}%`,
                      },
                    ]}
                  />
                </View>
              ) : null}
              <Pressable
                onPress={handleClose}
                style={[styles.cancelPill, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
              >
                <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '600' }}>
                  {tMobile(props.language, 'common.action.cancel')}
                </Text>
              </Pressable>
            </View>
          </View>
        ) : payload.confirmDownload ? (
          <View style={[styles.loadingStage, { backgroundColor: theme.colors.surface }]}>
            <View
              style={[
                styles.loadingCard,
                { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.border },
              ]}
            >
              <Reicon name="fileText" color={theme.colors.textSecondary} size={28} boxSize={40} />
              <Text
                style={{ color: theme.colors.text, fontSize: 14.5, fontWeight: '600', textAlign: 'center' }}
                numberOfLines={2}
              >
                {payload.name}
              </Text>
              <Text style={{ color: theme.colors.muted, fontSize: 13, fontVariant: ['tabular-nums'] }}>
                {formatByteCount(payload.confirmDownload.bytes)}
              </Text>
              <Pressable
                onPress={payload.confirmDownload.onConfirm}
                style={[
                  styles.cancelPill,
                  { backgroundColor: theme.colors.ctaNeutral, borderColor: theme.colors.ctaNeutral },
                ]}
              >
                <Text style={{ color: theme.colors.onCtaNeutral, fontSize: 13, fontWeight: '600' }}>
                  {tMobile(props.language, 'mobile.workspace.downloadAndPreview', {
                    size: formatByteCount(payload.confirmDownload.bytes) || '—',
                  })}
                </Text>
              </Pressable>
            </View>
          </View>
        ) : payload.tooLargeNotice ? (
          <View style={[styles.loadingStage, { backgroundColor: theme.colors.surface }]}>
            <View
              style={[
                styles.loadingCard,
                { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.border },
              ]}
            >
              <Reicon name="fileText" color={theme.colors.muted} size={28} boxSize={40} />
              <Text
                style={{ color: theme.colors.text, fontSize: 14.5, fontWeight: '600', textAlign: 'center' }}
                numberOfLines={2}
              >
                {payload.name}
              </Text>
              <Text style={{ color: theme.colors.muted, fontSize: 13, textAlign: 'center', lineHeight: 19 }}>
                {payload.tooLargeNotice}
              </Text>
              {payload.onCopyPath ? (
                <Pressable
                  onPress={payload.onCopyPath}
                  style={[styles.cancelPill, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '600' }}>
                    {tMobile(props.language, 'mobile.workspace.copyPath')}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          </View>
        ) : payload.errorText ? (
          <View style={[styles.loadingStage, { backgroundColor: theme.colors.surface }]}>
            <View
              style={[
                styles.loadingCard,
                { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.border },
              ]}
            >
              <Reicon name="alertCircle" color={theme.colors.danger} size={26} boxSize={36} />
              <Text
                style={{ color: theme.colors.text, fontSize: 14.5, fontWeight: '600', textAlign: 'center' }}
                numberOfLines={2}
              >
                {payload.name}
              </Text>
              <Text style={{ color: theme.colors.muted, fontSize: 13, textAlign: 'center', lineHeight: 19 }}>
                {payload.errorText}
              </Text>
              {payload.onRetry ? (
                <Pressable
                  onPress={payload.onRetry}
                  style={[
                    styles.cancelPill,
                    { backgroundColor: theme.colors.ctaNeutral, borderColor: theme.colors.ctaNeutral },
                  ]}
                >
                  <Text style={{ color: theme.colors.onCtaNeutral, fontSize: 13, fontWeight: '600' }}>
                    {tMobile(props.language, 'common.action.retry')}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          </View>
        ) : viewMode === 'select' && payload.text !== undefined ? (
          <View style={{ flex: 1, backgroundColor: theme.colors.surface }}>
            <NativeSelectableDocumentView
              segments={selectSegments}
              menuActions={selectPlan.nativeMenuActions}
              command={selectionCommand}
              bottomInset={32}
              onSelectionChange={(e: SelectableSelectionEvent) =>
                setSelectedText(e.hasSelection ? sanitizeSelectedText(e.selectedText) : '')
              }
              onMenuAction={(e: SelectableMenuActionEvent) => {
                void handleSelectAction(e.actionId as MobileSelectionActionId, e.selectedText);
              }}
              onLinkPress={(url) => void openMobileExternalLink(url, (target) => Linking.openURL(target))}
            />
            <SelectionActionDock
              language={props.language}
              hasSelection={selectedText.trim().length > 0}
              selectedCharCount={selectedText.trim().length}
              dockActions={selectPlan.dockActions}
              onAction={(action) => void handleSelectAction(action, selectedText)}
              onCopyAll={() => void handleSelectAction('copy', selectPlainFull)}
              onClearSelection={() => {
                selectionCommandSeqRef.current += 1;
                setSelectionCommand({ seq: selectionCommandSeqRef.current, kind: 'clear' });
                setSelectedText('');
              }}
            />
          </View>
        ) : canToggleSource && viewMode === 'source' && payload.text !== undefined ? (
          <ScrollView style={{ flex: 1, backgroundColor: theme.colors.codeBg }}>
            <ScrollView horizontal showsHorizontalScrollIndicator={false}>
              <HighlightedCodeText code={payload.text} language={codeLang} />
            </ScrollView>
          </ScrollView>
        ) : payload.kind === 'video' && payload.localUri ? (
          <MobileVideoPlayer
            uri={payload.localUri}
            name={payload.name}
            mimeType={payload.mimeType}
            language={props.language}
          />
        ) : payload.kind === 'audio' && payload.localUri ? (
          <MobileAudioPreviewBody uri={payload.localUri} name={payload.name} language={props.language} />
        ) : (payload.kind === 'sheet' ||
            payload.kind === 'docx' ||
            payload.kind === 'pptx' ||
            payload.kind === 'epub') &&
          (payload.sheet || payload.docx || payload.pptx || payload.epub) ? (
          <MobileRichDocPreviewBody
            kind={payload.kind}
            language={props.language}
            sheet={payload.sheet}
            onSelectSheet={payload.onSelectSheet}
            docx={payload.docx}
            pptx={payload.pptx}
            epub={payload.epub}
            onSelectChapter={payload.onSelectChapter}
          />
        ) : payload.kind === 'pdf' && payload.localUri ? (
          <MobilePdfPreview localUri={payload.localUri} name={payload.name} language={props.language} />
        ) : payload.kind === 'html' && (payload.renderedHtml !== undefined || payload.text !== undefined) ? (
          <View style={{ flex: 1 }}>
            <View
              style={[
                styles.noticeBar,
                { backgroundColor: theme.colors.quiet, borderBottomColor: theme.colors.border },
              ]}
            >
              <Text style={{ color: theme.colors.muted, fontSize: 11.5 }}>
                {payload.optimizedAssetCount && payload.optimizedAssetCount > 0
                  ? tMobile(props.language, 'mobile.projects.htmlOptimizedBadge', {
                      count: payload.optimizedAssetCount,
                    })
                  : tMobile(props.language, 'mobile.workspace.zeroEgressCspSandboxExternal')}
              </Text>
            </View>
            {htmlHydration.hydrating || htmlHydration.failedCount > 0 ? (
              <View
                style={[
                  styles.noticeBar,
                  {
                    backgroundColor: theme.colors.surface,
                    borderBottomColor: theme.colors.border,
                    flexDirection: 'row',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                  },
                ]}
              >
                <Text style={{ color: theme.colors.text, fontSize: 12, flex: 1 }}>
                  {htmlHydration.hydrating
                    ? tMobile(props.language, 'mobile.projects.htmlHydratingAssets', {
                        loaded: htmlHydration.loadedCount,
                        total: htmlHydration.totalCount,
                      })
                    : tMobile(props.language, 'mobile.projects.htmlHydrationFailed', {
                        count: htmlHydration.failedCount,
                      })}
                </Text>
                {!htmlHydration.hydrating && htmlHydration.failedCount > 0 ? (
                  <Pressable onPress={htmlHydration.retry} hitSlop={6}>
                    <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: '600' }}>
                      {tMobile(props.language, 'mobile.projects.htmlHydrationRetry')}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            ) : null}
            {payload.skippedAssets && payload.skippedAssets.length > 0 ? (
              <View
                style={[
                  styles.noticeBar,
                  { backgroundColor: theme.colors.surface, borderBottomColor: theme.colors.border },
                ]}
              >
                <Text style={{ color: theme.colors.muted, fontSize: 11.5 }}>
                  {tMobile(props.language, 'mobile.projects.htmlLocalAssetsSkipped', {
                    count: payload.skippedAssets.length,
                  })}
                </Text>
              </View>
            ) : null}
            <SandboxedWebView
              ref={htmlWebViewRef}
              key={htmlWebViewKey}
              slotPriority="modal"
              language={props.language}
              originWhitelist={['about:blank', 'data:*']}
              source={{
                html: buildSandboxedArtifactHtml(payload.renderedHtml ?? payload.text ?? '', {
                  themeCss,
                  allowBlobAssets: hasHtmlDeferred,
                  includeDeferredHydrationBridge: hasHtmlDeferred,
                }),
              }}
              javaScriptEnabled
              domStorageEnabled={false}
              mixedContentMode="never"
              allowFileAccess={false}
              onLoadEnd={() =>
                setHtmlReadyState((prev) => ({
                  key: htmlWebViewKey,
                  tick: prev.key === htmlWebViewKey ? prev.tick + 1 : 1,
                }))
              }
              onShouldStartLoadWithRequest={(req) => isArtifactNavigationAllowed(req.url)}
              style={{ flex: 1, backgroundColor: theme.colors.surface }}
            />
          </View>
        ) : payload.kind === 'text' && payload.text !== undefined ? (
          isMd && props.renderMarkdown ? (
            <ScrollView contentContainerStyle={{ padding: 18, paddingBottom: 32 }}>
              {payload.truncated ? (
                <Text style={{ color: theme.colors.muted, fontSize: 12, marginBottom: 10 }}>
                  {tMobile(props.language, 'mobile.workspace.previewTruncated')}
                </Text>
              ) : null}
              {props.renderMarkdown(payload.text, props.language)}
            </ScrollView>
          ) : payload.lineStart ? (
            <MobileLineNumberedCodeBody
              text={payload.text}
              lineStart={payload.lineStart}
              lineEnd={payload.lineEnd}
              truncated={payload.truncated}
              language={props.language}
            />
          ) : (
            <ScrollView style={{ flex: 1, backgroundColor: theme.colors.codeBg }}>
              {payload.truncated ? (
                <View
                  style={[
                    styles.noticeBar,
                    { backgroundColor: theme.colors.quiet, borderBottomColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
                    {tMobile(props.language, 'mobile.workspace.previewTruncated')}
                  </Text>
                </View>
              ) : null}
              <ScrollView horizontal showsHorizontalScrollIndicator={false}>
                <HighlightedCodeText code={payload.text} language={codeLang} />
              </ScrollView>
            </ScrollView>
          )
        ) : (
          <View style={styles.binaryFallback}>
            <Reicon name="fileText" color={theme.colors.muted} size={32} boxSize={44} />
            <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '600', marginTop: 12 }}>
              {payload.name}
            </Text>
            <Text style={{ color: theme.colors.muted, fontSize: 13, marginTop: 4, textAlign: 'center' }}>
              {tMobile(props.language, 'mobile.workspace.useTheShareButtonAbove')}
            </Text>
            {payload.onDownloadAndShare ? (
              <Pressable
                onPress={payload.onDownloadAndShare}
                style={[
                  styles.cancelPill,
                  {
                    marginTop: 14,
                    backgroundColor: theme.colors.ctaNeutral,
                    borderColor: theme.colors.ctaNeutral,
                  },
                ]}
              >
                <Text style={{ color: theme.colors.onCtaNeutral, fontSize: 13, fontWeight: '600' }}>
                  {tMobile(props.language, 'mobile.workspace.downloadAndShareOriginal')}
                </Text>
              </Pressable>
            ) : null}
          </View>
        )}
      </AdaptiveSheetModal>
    </>
  );
}

const styles = StyleSheet.create({
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  iconBtn: { width: 34, height: 34, alignItems: 'center', justifyContent: 'center' },
  shareBtn: { paddingHorizontal: 12, paddingVertical: 7 },
  loadingStage: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  loadingCard: {
    width: '100%',
    maxWidth: 320,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 20,
    paddingVertical: 22,
    alignItems: 'center',
    gap: 10,
  },
  progressTrack: {
    width: '100%',
    height: 3,
    borderRadius: 999,
    overflow: 'hidden',
    marginTop: 2,
  },
  progressFill: {
    height: '100%',
    borderRadius: 999,
  },
  cancelPill: {
    marginTop: 4,
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  noticeBar: { paddingHorizontal: 16, paddingVertical: 8, borderBottomWidth: StyleSheet.hairlineWidth },
  moreMenuBar: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  moreMenuChip: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
  },
  binaryFallback: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 32 },
});
