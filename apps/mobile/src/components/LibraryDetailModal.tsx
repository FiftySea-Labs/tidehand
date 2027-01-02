import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Image as ExpoImage } from 'expo-image';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { isFileSharingAvailable, shareFileSafely } from '../features/media/safeSharing';
import { SandboxedWebView } from './rich-content/SandboxedWebView';
import { buildSandboxedArtifactHtml, isArtifactNavigationAllowed } from '../features/attention/attentionStore';
import {
  canTransferDownloadLibraryItem,
  extractDataUrlBase64,
  formatLibraryBytes,
  parseLibraryItemRawId,
  type MobileLibraryItem,
  type MobileLibraryPreviewPayload,
} from '../features/library/libraryClient';
import {
  libraryCategoryLabel as categoryLabel,
  libraryOriginLabel as originLabel,
  writeBase64ToLibraryCache,
  writeTextToLibraryCache,
} from '../features/library/libraryDetailHelpers';
import { isVideoMedia, uint8ArrayToBase64 } from '../features/media/binaryUtils';
import { formatRemoteErrorMessage } from '../features/security/aclPermissions';
import { tMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { Reicon } from './Reicon';
import { RichMessageContent } from './RichMessageContent';
import { AdaptiveSheetModal } from './AdaptiveSheetFrame';
import { MobileImageLightbox } from './rich-content/MobileImageLightbox';
import { MobilePdfPreview } from './rich-content/MobilePdfPreview';
import { MobileVideoPlayer } from './rich-content/MobileVideoPlayer';
import { useRetainedModalValue } from './SafeModal';

/**
 * Full mobile Library detail & inline preview sheet:
 * - Zero-dependency Office previews (XLSX/CSV sheets, DOCX paragraphs, PPTX slides);
 * - Markdown (Rendered / Source toggle), code/text, CSP-sandboxed HTML WebView;
 * - Images & PDFs: inline small frames (<=450 KiB) or automatic E2EE chunked download;
 * - Provenance navigation, system share/save (`expo-sharing`), and "Continue with BOT".
 */
export function LibraryDetailModal(props: {
  item: MobileLibraryItem | null;
  language: MobileLanguage;
  canPreview: boolean;
  canDownload: boolean;
  canSendToBot: boolean;
  onFetchPreview: (itemId: string, sheet?: string) => Promise<MobileLibraryPreviewPayload>;
  onDownloadAttachment: (
    attachmentId: string,
    owner?: { kind: 'bot' | 'flow'; id: string },
    onProgress?: (percent: number) => void,
    options?: {
      nameHint?: string;
      mimeHint?: string;
      variant?: 'original' | 'playable_mp4';
      preferCachedFile?: boolean;
      signal?: AbortSignal;
    },
  ) => Promise<{
    name: string;
    mimeType: string;
    bytes: Uint8Array;
    sha256: string;
    localUri?: string;
    transcoded?: boolean;
  }>;
  onDownloadArtifact: (
    runId: string,
    artifactId: string,
    onProgress?: (percent: number) => void,
    options?: {
      nameHint?: string;
      mimeHint?: string;
      variant?: 'original' | 'playable_mp4';
      preferCachedFile?: boolean;
      signal?: AbortSignal;
    },
  ) => Promise<{
    name: string;
    mimeType: string;
    bytes: Uint8Array;
    sha256: string;
    localUri?: string;
    transcoded?: boolean;
  }>;
  onDownloadAttachmentPreview?: (
    attachmentId: string,
    owner?: { kind: 'bot' | 'flow'; id: string },
    options?: { maxEdge?: number; nameHint?: string },
  ) => Promise<{
    name: string;
    mimeType: string;
    bytes: number;
    originalBytes: number;
    preview: boolean;
    fullAvailable: boolean;
    localUri?: string;
  }>;
  onDownloadArtifactPreview?: (
    runId: string,
    artifactId: string,
    options?: { maxEdge?: number },
  ) => Promise<{
    name: string;
    mimeType: string;
    bytes: number;
    originalBytes: number;
    preview: boolean;
    fullAvailable: boolean;
    localUri?: string;
  } | null>;
  onOpenSource: (item: MobileLibraryItem) => void;
  onSendToBot: (item: MobileLibraryItem) => void;
  onClose: () => void;
  onDismiss?: () => void;
}) {
  const { theme } = useMobileTheme();
  const [item, clearRetainedItem] = useRetainedModalValue(props.item);
  const [preview, setPreview] = useState<MobileLibraryPreviewPayload | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [mdMode, setMdMode] = useState<'rendered' | 'source'>('rendered');
  const [localFileUri, setLocalFileUri] = useState<string | null>(null);
  const [localFileMeta, setLocalFileMeta] = useState<{ name?: string; mimeType?: string; transcoded?: boolean } | null>(
    null,
  );
  const [localFileIsPreview, setLocalFileIsPreview] = useState(false);
  const [downloadPercent, setDownloadPercent] = useState<number | null>(null);
  const [sharing, setSharing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [imageFailed, setImageFailed] = useState(false);
  const [imageLightboxOpen, setImageLightboxOpen] = useState(false);
  const [fullscreenPdfOpen, setFullscreenPdfOpen] = useState(false);
  const scrollViewRef = useRef<ScrollView | null>(null);
  const loadSeqRef = useRef(0);
  const downloadAbortRef = useRef<AbortController | null>(null);

  const abortActiveDownload = useCallback(() => {
    downloadAbortRef.current?.abort();
    downloadAbortRef.current = null;
  }, []);

  useEffect(() => () => abortActiveDownload(), [abortActiveDownload]);

  useEffect(() => {
    setImageFailed(false);
  }, [props.item?.id, localFileUri, preview?.dataUrl]);

  const downloadBinaryToLocal = useCallback(
    async (
      targetItem: MobileLibraryItem,
      signal?: AbortSignal,
    ): Promise<{ uri: string; name?: string; mimeType?: string; transcoded?: boolean } | null> => {
      const parsed = parseLibraryItemRawId(targetItem);
      if (!parsed) return null;
      const isVideo = isVideoMedia(targetItem.name, targetItem.mimeType);
      const dlOptions = {
        nameHint: targetItem.name,
        mimeHint: targetItem.mimeType,
        variant: isVideo ? ('playable_mp4' as const) : undefined,
        preferCachedFile: true,
        signal,
      };
      if (parsed.kind === 'attachment') {
        const res = await props.onDownloadAttachment(
          parsed.attachmentId,
          parsed.owner,
          (pct) => {
            if (!signal?.aborted) setDownloadPercent(pct);
          },
          dlOptions,
        );
        const uri = res.localUri ?? (await writeBase64ToLibraryCache(targetItem, uint8ArrayToBase64(res.bytes)));
        return uri ? { uri, name: res.name, mimeType: res.mimeType, transcoded: res.transcoded } : null;
      }
      if (parsed.kind === 'artifact') {
        const res = await props.onDownloadArtifact(
          parsed.runId,
          parsed.artifactId,
          (pct) => {
            if (!signal?.aborted) setDownloadPercent(pct);
          },
          dlOptions,
        );
        const uri = res.localUri ?? (await writeBase64ToLibraryCache(targetItem, uint8ArrayToBase64(res.bytes)));
        return uri ? { uri, name: res.name, mimeType: res.mimeType, transcoded: res.transcoded } : null;
      }
      return null;
    },
    [props.onDownloadArtifact, props.onDownloadAttachment],
  );

  const loadPreview = useCallback(
    async (targetItem: MobileLibraryItem, requestedSheet?: string) => {
      abortActiveDownload();
      const seq = ++loadSeqRef.current;
      const isStale = () => seq !== loadSeqRef.current;
      if (targetItem.status !== 'available' || !props.canPreview) {
        setPreview(null);
        setLoadingPreview(false);
        return;
      }
      setLoadingPreview(true);
      setPreviewError(null);
      const controller = new AbortController();
      downloadAbortRef.current = controller;
      try {
        const payload = await props.onFetchPreview(targetItem.id, requestedSheet);
        if (isStale() || controller.signal.aborted) return;
        setPreview(payload);

        // Cache inline PDF/image dataUrls to a local file URI so iOS WebView/Sharing can consume them.
        if (payload.dataUrl && (payload.previewKind === 'pdf' || payload.previewKind === 'image')) {
          const decoded = extractDataUrlBase64(payload.dataUrl);
          if (decoded) {
            const uri = await writeBase64ToLibraryCache(targetItem, decoded.base64).catch(() => null);
            if (!isStale() && uri) {
              setLocalFileUri(uri);
              setLocalFileMeta({ name: targetItem.name, mimeType: targetItem.mimeType });
              setLocalFileIsPreview(false);
            }
          }
        } else if (
          (payload.reason === 'TRANSFER_REQUIRED' || isVideoMedia(targetItem.name, targetItem.mimeType)) &&
          canTransferDownloadLibraryItem(targetItem, props.canDownload)
        ) {
          // For >450 KiB images, try fast on-demand preview first (`attachment-preview-v1`).
          if (payload.previewKind === 'image') {
            const parsed = parseLibraryItemRawId(targetItem);
            if (parsed?.kind === 'attachment' && props.onDownloadAttachmentPreview) {
              const prev = await props
                .onDownloadAttachmentPreview(parsed.attachmentId, parsed.owner, {
                  maxEdge: 1024,
                  nameHint: targetItem.name,
                })
                .catch(() => null);
              if (!isStale() && prev?.localUri) {
                setLocalFileUri(prev.localUri);
                setLocalFileMeta({ name: prev.name, mimeType: prev.mimeType });
                setLocalFileIsPreview(prev.preview);
                return;
              }
            } else if (parsed?.kind === 'artifact' && props.onDownloadArtifactPreview) {
              const prev = await props
                .onDownloadArtifactPreview(parsed.runId, parsed.artifactId, { maxEdge: 1024 })
                .catch(() => null);
              if (!isStale() && prev?.localUri) {
                setLocalFileUri(prev.localUri);
                setLocalFileMeta({ name: prev.name, mimeType: prev.mimeType });
                setLocalFileIsPreview(prev.preview);
                return;
              }
            }
          }
          if (isStale() || controller.signal.aborted) return;
          // Automatically pull full encrypted bytes over E2EE chunked transfer for PDFs, videos, or preview fallback.
          setDownloadPercent(0);
          try {
            const dl = await downloadBinaryToLocal(targetItem, controller.signal);
            if (!isStale() && !controller.signal.aborted && dl?.uri) {
              setLocalFileUri(dl.uri);
              setLocalFileMeta({ name: dl.name, mimeType: dl.mimeType, transcoded: dl.transcoded });
              setLocalFileIsPreview(false);
            }
          } finally {
            if (!isStale()) setDownloadPercent(null);
          }
        }
      } catch (err) {
        if (isStale() || controller.signal.aborted) return;
        setPreviewError(formatRemoteErrorMessage(err, props.language));
      } finally {
        if (downloadAbortRef.current === controller) downloadAbortRef.current = null;
        if (!isStale()) setLoadingPreview(false);
      }
    },
    [
      abortActiveDownload,
      downloadBinaryToLocal,
      props.canDownload,
      props.canPreview,
      props.language,
      props.onDownloadArtifactPreview,
      props.onDownloadAttachmentPreview,
      props.onFetchPreview,
    ],
  );

  useEffect(() => {
    abortActiveDownload();
    loadSeqRef.current++;
    setPreview(null);
    setPreviewError(null);
    setLocalFileUri(null);
    setLocalFileMeta(null);
    setLocalFileIsPreview(false);
    setDownloadPercent(null);
    setNotice(null);
    setMdMode('rendered');
    setImageLightboxOpen(false);
    setFullscreenPdfOpen(false);
    if (props.item) {
      void loadPreview(props.item);
    }
    return () => {
      abortActiveDownload();
    };
  }, [abortActiveDownload, props.item, loadPreview]);

  const handleShare = useCallback(async () => {
    if (!item || sharing) return;
    if (Platform.OS === 'ios') {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    }
    setSharing(true);
    setNotice(null);
    try {
      const available = await isFileSharingAvailable();
      if (!available) {
        setNotice(tMobile(props.language, 'mobile.library.shareUnavailable'));
        return;
      }
      let uri = localFileIsPreview ? null : localFileUri;
      let shareName = localFileIsPreview ? item.name : localFileMeta?.name || item.name;
      let shareMime = localFileIsPreview ? item.mimeType : localFileMeta?.mimeType || item.mimeType;
      if (!uri && canTransferDownloadLibraryItem(item, props.canDownload)) {
        setDownloadPercent(0);
        try {
          const dl = await downloadBinaryToLocal(item);
          if (dl?.uri) {
            uri = dl.uri;
            shareName = dl.name || item.name;
            shareMime = dl.mimeType || item.mimeType;
            setLocalFileUri(dl.uri);
            setLocalFileMeta({ name: dl.name, mimeType: dl.mimeType, transcoded: dl.transcoded });
            setLocalFileIsPreview(false);
          }
        } finally {
          setDownloadPercent(null);
        }
      }
      if (!uri && preview?.dataUrl) {
        const decoded = extractDataUrlBase64(preview.dataUrl);
        if (decoded) {
          uri = await writeBase64ToLibraryCache(item, decoded.base64).catch(() => null);
          if (uri) setLocalFileUri(uri);
        }
      }
      if (!uri && typeof preview?.text === 'string') {
        uri = await writeTextToLibraryCache(item, preview.text).catch(() => null);
        if (uri) setLocalFileUri(uri);
      }
      if (!uri) {
        setNotice(tMobile(props.language, 'mobile.library.shareDownloadUnsupported'));
        return;
      }
      const shareRes = await shareFileSafely(uri, {
        mimeType: shareMime || undefined,
        dialogTitle: shareName,
      });
      if (!shareRes.ok && shareRes.reason !== 'busy') {
        if (shareRes.reason === 'unavailable') {
          setNotice(tMobile(props.language, 'mobile.library.shareUnavailable'));
        } else {
          setNotice(formatRemoteErrorMessage(shareRes.error ?? new Error(shareRes.reason), props.language));
        }
      }
    } catch (err) {
      setNotice(formatRemoteErrorMessage(err, props.language));
    } finally {
      setSharing(false);
    }
  }, [
    downloadBinaryToLocal,
    item,
    localFileIsPreview,
    localFileMeta,
    localFileUri,
    preview,
    props.canDownload,
    props.language,
    sharing,
  ]);

  const handleCopyName = useCallback(async () => {
    if (!item) return;
    await Clipboard.setStringAsync(item.name).catch(() => {});
    setNotice(tMobile(props.language, 'mobile.library.copied'));
  }, [item, props.language]);

  const contextLabel = useMemo(() => {
    if (!item) return '';
    if (item.entryKind === 'workspace_doc') {
      return item.provenance.workspaceRelPath ?? tMobile(props.language, 'mobile.library.workspaceDocContext');
    }
    if (item.provenance.sourceKind === 'flow' && item.provenance.runId) {
      return tMobile(props.language, 'mobile.library.runLabel', { id: item.provenance.runId.slice(0, 8) });
    }
    if (item.provenance.sessionTitle) return item.provenance.sessionTitle;
    return item.provenance.sourceName;
  }, [item, props.language]);

  const canShareCurrent =
    Boolean(item && item.status === 'available') &&
    (Boolean(localFileUri) ||
      Boolean(item && canTransferDownloadLibraryItem(item, props.canDownload)) ||
      Boolean(preview?.dataUrl) ||
      typeof preview?.text === 'string');

  const isFullscreenPdfActive = Boolean(
    fullscreenPdfOpen && item && item.status === 'available' && preview?.previewKind === 'pdf' && localFileUri,
  );

  const handleSheetClose = useCallback(() => {
    // On iOS `pageSheet`, UIKit has already committed native swipe-down dismissal when
    // `onRequestClose` fires, so sub-view state must reset and `props.onClose()` MUST run
    // unconditionally to prevent React `visible` state from wedging at `true`.
    if (Platform.OS === 'ios') {
      if (imageLightboxOpen) setImageLightboxOpen(false);
      if (fullscreenPdfOpen) setFullscreenPdfOpen(false);
      props.onClose();
      return;
    }
    if (imageLightboxOpen) {
      setImageLightboxOpen(false);
      return;
    }
    if (fullscreenPdfOpen) {
      setFullscreenPdfOpen(false);
      return;
    }
    props.onClose();
  }, [fullscreenPdfOpen, imageLightboxOpen, props.onClose]);

  const handleEnterFullscreenPdf = useCallback(() => {
    scrollViewRef.current?.scrollTo({ y: 0, animated: false });
    setFullscreenPdfOpen(true);
  }, []);

  return (
    <AdaptiveSheetModal
      visible={Boolean(props.item)}
      onClose={handleSheetClose}
      onDismiss={() => {
        clearRetainedItem();
        props.onDismiss?.();
      }}
      showIosGrabber
      maxWidth={860}
      testID="library.detailModal"
    >
      <View style={[styles.header, { borderBottomColor: theme.colors.border }]}>
        {isFullscreenPdfActive ? (
          <Pressable
            onPress={() => setFullscreenPdfOpen(false)}
            hitSlop={10}
            style={styles.iconBtn}
            accessibilityLabel={tMobile(props.language, 'common.action.close')}
            testID="library.detail.exitFullscreenPdf"
          >
            <Reicon name="back" color={theme.colors.text} size={18} />
          </Pressable>
        ) : (
          <Pressable onPress={props.onClose} hitSlop={10} style={styles.iconBtn} testID="library.detail.close">
            <Reicon name="x" color={theme.colors.text} size={18} />
          </Pressable>
        )}
        <Text style={{ color: theme.colors.text, fontSize: 15.5, fontWeight: '600', flex: 1 }} numberOfLines={1}>
          {isFullscreenPdfActive ? (item?.name ?? '') : tMobile(props.language, 'mobile.library.previewTitle')}
        </Text>
        {canShareCurrent ? (
          <Pressable
            disabled={sharing}
            onPress={() => void handleShare()}
            hitSlop={8}
            style={styles.iconBtn}
            testID="library.detail.shareIcon"
          >
            {sharing ? (
              <ActivityIndicator size="small" color={theme.colors.accent} />
            ) : (
              <Reicon name="share" color={theme.colors.text} size={18} />
            )}
          </Pressable>
        ) : null}
      </View>

      {!item ? null : (
        <ScrollView
          ref={scrollViewRef}
          style={styles.scrollView}
          scrollEnabled={!isFullscreenPdfActive}
          contentContainerStyle={isFullscreenPdfActive ? styles.fullscreenPdfScrollContent : styles.scrollContent}
          keyboardShouldPersistTaps="handled"
        >
          {/* File title & subtitle */}
          {!isFullscreenPdfActive ? (
            <View style={{ gap: 4 }}>
              <Pressable onLongPress={() => void handleCopyName()}>
                <Text
                  style={{
                    color: theme.colors.text,
                    fontSize: theme.typography.heading,
                    fontWeight: '700',
                    letterSpacing: -0.3,
                  }}
                >
                  {item.name}
                </Text>
              </Pressable>
              <Text style={{ color: theme.colors.muted, fontSize: 12.5 }}>
                {categoryLabel(item.category, props.language)} · {formatLibraryBytes(item.bytes)}
                {item.sha256 ? ` · ${tMobile(props.language, 'mobile.library.e2eeVerified')}` : ''}
              </Text>
            </View>
          ) : null}

          {!isFullscreenPdfActive && notice ? (
            <View style={[styles.banner, { backgroundColor: theme.colors.quiet }]}>
              <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5 }}>{notice}</Text>
            </View>
          ) : null}

          {!isFullscreenPdfActive && item.status === 'missing' ? (
            <View style={[styles.banner, { backgroundColor: theme.colors.warningBg }]}>
              <Text style={{ color: theme.colors.warningFg, fontSize: 13, lineHeight: 19 }}>
                {tMobile(props.language, 'mobile.library.missingFile')}
              </Text>
            </View>
          ) : null}

          {!isFullscreenPdfActive && item.dangerous ? (
            <View style={[styles.banner, { backgroundColor: theme.colors.dangerBg }]}>
              <Reicon name="shieldAlert" color={theme.colors.dangerFg} size={16} boxSize={20} />
              <Text style={{ color: theme.colors.dangerFg, fontSize: 12.5, flex: 1, lineHeight: 18 }}>
                {tMobile(props.language, 'mobile.library.dangerousFileNote')}
              </Text>
            </View>
          ) : null}

          {/* Inline preview stage (expands in-place for fullscreen PDF with a single mounted WebView) */}
          {item.status === 'available' ? (
            <View
              style={
                isFullscreenPdfActive
                  ? styles.fullscreenPreviewStage
                  : [styles.previewStage, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]
              }
              testID="library.detail.previewStage"
            >
              {loadingPreview || downloadPercent !== null ? (
                <View style={styles.centerStage}>
                  <ActivityIndicator color={theme.colors.accent} />
                  <Text style={{ color: theme.colors.muted, fontSize: 13, marginTop: 10 }}>
                    {downloadPercent !== null
                      ? downloadPercent === 0 && isVideoMedia(item.name, item.mimeType)
                        ? tMobile(props.language, 'mobile.media.videoPreparing')
                        : tMobile(props.language, 'mobile.library.downloadingFile', { percent: downloadPercent })
                      : tMobile(props.language, 'mobile.library.loadingPreview')}
                  </Text>
                  {downloadPercent !== null ? (
                    <Pressable
                      onPress={() => {
                        abortActiveDownload();
                        setDownloadPercent(null);
                        setLoadingPreview(false);
                      }}
                      style={[
                        styles.cancelDownloadBtn,
                        { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border },
                      ]}
                    >
                      <Text style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '600' }}>
                        {tMobile(props.language, 'common.action.cancel')}
                      </Text>
                    </Pressable>
                  ) : null}
                </View>
              ) : previewError ? (
                <View style={styles.centerStage}>
                  <Text style={{ color: theme.colors.dangerFg, fontSize: 13, textAlign: 'center' }}>
                    {previewError}
                  </Text>
                </View>
              ) : !preview ? (
                <View style={styles.centerStage}>
                  <Text style={{ color: theme.colors.muted, fontSize: 13, textAlign: 'center' }}>
                    {tMobile(props.language, 'mobile.library.previewUnavailable')}
                  </Text>
                </View>
              ) : preview.previewKind === 'sheet' && preview.sheet ? (
                <View style={{ gap: 10 }}>
                  <View style={styles.sheetTopBar}>
                    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 6 }}>
                      {preview.sheet.sheets.map((sheetName) => {
                        const active = sheetName === preview.sheet!.activeSheet;
                        return (
                          <Pressable
                            key={sheetName}
                            onPress={() => void loadPreview(item, sheetName)}
                            style={[
                              styles.sheetTab,
                              {
                                backgroundColor: active ? theme.colors.selected : theme.colors.quiet,
                                borderColor: active ? theme.colors.accent : 'transparent',
                              },
                            ]}
                          >
                            <Text
                              style={{
                                color: active ? theme.colors.text : theme.colors.textSecondary,
                                fontSize: 12,
                                fontWeight: active ? '600' : '500',
                              }}
                            >
                              {sheetName}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </ScrollView>
                    <Text style={{ color: theme.colors.muted, fontSize: 11.5 }}>
                      {tMobile(props.language, 'mobile.library.rowsCount', {
                        shown: preview.sheet.rows.length,
                        total: preview.sheet.totalRows,
                      })}
                    </Text>
                  </View>

                  <ScrollView horizontal showsHorizontalScrollIndicator>
                    <View>
                      {preview.sheet.rows.slice(0, 60).map((row, rIdx) => (
                        <View
                          key={`r-${rIdx}`}
                          style={[
                            styles.tableRow,
                            {
                              backgroundColor: rIdx === 0 ? theme.colors.quiet : 'transparent',
                              borderBottomColor: theme.colors.border,
                            },
                          ]}
                        >
                          {row.slice(0, 12).map((cell, cIdx) => (
                            <Text
                              key={`c-${rIdx}-${cIdx}`}
                              style={[
                                styles.tableCell,
                                {
                                  color: rIdx === 0 ? theme.colors.text : theme.colors.textSecondary,
                                  fontWeight: rIdx === 0 ? '600' : '400',
                                },
                              ]}
                              numberOfLines={2}
                            >
                              {cell}
                            </Text>
                          ))}
                        </View>
                      ))}
                    </View>
                  </ScrollView>
                </View>
              ) : preview.previewKind === 'docx' && preview.docx ? (
                <View style={{ gap: 10 }}>
                  {preview.docx.paragraphs.map((para, idx) => (
                    <Text
                      key={`p-${idx}`}
                      style={{
                        color: theme.colors.text,
                        fontSize: theme.typography.base,
                        lineHeight: Math.round(theme.typography.base * 1.55),
                      }}
                    >
                      {para}
                    </Text>
                  ))}
                  {preview.docx.truncated ? (
                    <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
                      {tMobile(props.language, 'mobile.library.previewTruncated')}
                    </Text>
                  ) : null}
                </View>
              ) : preview.previewKind === 'pptx' && preview.pptx ? (
                <View style={{ gap: 12 }}>
                  {preview.pptx.slides.map((slide) => (
                    <View
                      key={`slide-${slide.index}`}
                      style={[
                        styles.slideCard,
                        { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border },
                      ]}
                    >
                      <Text style={{ color: theme.colors.muted, fontSize: 11, fontWeight: '600' }}>
                        {tMobile(props.language, 'mobile.library.slideNumber', { index: slide.index })}
                      </Text>
                      {slide.title ? (
                        <Text style={{ color: theme.colors.text, fontSize: 14.5, fontWeight: '600', marginTop: 2 }}>
                          {slide.title}
                        </Text>
                      ) : null}
                      {slide.lines.map((line, lIdx) => (
                        <Text
                          key={`sl-${slide.index}-${lIdx}`}
                          style={{ color: theme.colors.textSecondary, fontSize: 13, lineHeight: 19, marginTop: 3 }}
                        >
                          {line}
                        </Text>
                      ))}
                    </View>
                  ))}
                </View>
              ) : preview.previewKind === 'markdown' && typeof preview.text === 'string' ? (
                <View style={{ gap: 12 }}>
                  <View style={[styles.mdSwitch, { backgroundColor: theme.colors.quiet }]}>
                    {(['rendered', 'source'] as const).map((mode) => {
                      const active = mdMode === mode;
                      return (
                        <Pressable
                          key={mode}
                          onPress={() => setMdMode(mode)}
                          style={[
                            styles.mdSwitchBtn,
                            { backgroundColor: active ? theme.colors.surface : 'transparent' },
                          ]}
                        >
                          <Text
                            style={{
                              color: active ? theme.colors.text : theme.colors.muted,
                              fontSize: 12,
                              fontWeight: active ? '600' : '500',
                            }}
                          >
                            {tMobile(
                              props.language,
                              mode === 'rendered' ? 'mobile.library.renderedView' : 'mobile.library.sourceView',
                            )}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                  {mdMode === 'rendered' ? (
                    <RichMessageContent text={preview.text} language={props.language} />
                  ) : (
                    <Text
                      selectable
                      style={{
                        color: theme.colors.textSecondary,
                        fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
                        fontSize: 12.5,
                        lineHeight: 19,
                      }}
                    >
                      {preview.text}
                    </Text>
                  )}
                  {preview.truncated ? (
                    <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
                      {tMobile(props.language, 'mobile.library.previewTruncated')}
                    </Text>
                  ) : null}
                </View>
              ) : preview.previewKind === 'text' && typeof preview.text === 'string' ? (
                <View style={{ gap: 8 }}>
                  <Text
                    selectable
                    style={{
                      color: theme.colors.text,
                      fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
                      fontSize: 12.5,
                      lineHeight: 19,
                    }}
                  >
                    {preview.text}
                  </Text>
                  {preview.truncated ? (
                    <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
                      {tMobile(props.language, 'mobile.library.previewTruncated')}
                    </Text>
                  ) : null}
                </View>
              ) : preview.previewKind === 'html' && typeof preview.text === 'string' ? (
                <View style={{ height: 340, borderRadius: 12, overflow: 'hidden' }}>
                  <SandboxedWebView
                    slotPriority="modal"
                    language={props.language}
                    originWhitelist={['about:blank', 'data:*']}
                    source={{ html: buildSandboxedArtifactHtml(preview.text) }}
                    javaScriptEnabled
                    domStorageEnabled={false}
                    mixedContentMode="never"
                    allowFileAccess={false}
                    onShouldStartLoadWithRequest={(req) => isArtifactNavigationAllowed(req.url)}
                    style={{ flex: 1, backgroundColor: theme.colors.surface }}
                  />
                </View>
              ) : isVideoMedia(item.name, item.mimeType) && localFileUri ? (
                <MobileVideoPlayer
                  uri={localFileUri}
                  name={localFileMeta?.name || item.name}
                  mimeType={localFileMeta?.mimeType || item.mimeType}
                  language={props.language}
                  compact
                />
              ) : preview.previewKind === 'image' && (localFileUri || preview.dataUrl) ? (
                imageFailed ? (
                  <View style={styles.centerStage}>
                    <Reicon name="alertCircle" color={theme.colors.danger} size={28} boxSize={40} />
                    <Text style={{ color: theme.colors.muted, fontSize: 13, marginTop: 8, textAlign: 'center' }}>
                      {tMobile(props.language, 'common.media.imageDecodeFailed')}
                    </Text>
                  </View>
                ) : (
                  <Pressable onPress={() => setImageLightboxOpen(true)} style={styles.imageWrap}>
                    <ExpoImage
                      source={{ uri: localFileUri ?? preview.dataUrl! }}
                      style={styles.previewImage}
                      contentFit="contain"
                      cachePolicy="memory-disk"
                      onError={() => setImageFailed(true)}
                    />
                  </Pressable>
                )
              ) : preview.previewKind === 'pdf' && localFileUri ? (
                <View style={isFullscreenPdfActive ? styles.fullscreenPdfWrap : styles.compactPdfWrap}>
                  <MobilePdfPreview
                    localUri={localFileUri}
                    name={item.name}
                    language={props.language}
                    compact={!isFullscreenPdfActive}
                    onExpandFullscreen={handleEnterFullscreenPdf}
                  />
                </View>
              ) : preview.previewKind === 'pdf' ? (
                <View style={styles.centerStage}>
                  <Reicon name="filePdf" color={theme.colors.muted} size={28} boxSize={40} />
                  <Text style={{ color: theme.colors.textSecondary, fontSize: 13, marginTop: 8, textAlign: 'center' }}>
                    {tMobile(props.language, 'mobile.library.previewUnavailable')}
                  </Text>
                </View>
              ) : (
                <View style={styles.centerStage}>
                  <Reicon name="fileText" color={theme.colors.muted} size={28} boxSize={40} />
                  <Text style={{ color: theme.colors.muted, fontSize: 13, marginTop: 8, textAlign: 'center' }}>
                    {tMobile(props.language, 'mobile.library.previewUnavailable')}
                  </Text>
                </View>
              )}
            </View>
          ) : null}

          {/* Provenance & attributes list */}
          {!isFullscreenPdfActive ? (
            <View style={[styles.metaSection, { borderTopColor: theme.colors.border }]}>
              <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600', marginBottom: 4 }}>
                {tMobile(props.language, 'mobile.library.sectionMeta')}
              </Text>

              <Pressable onPress={() => props.onOpenSource(item)} style={styles.metaRow}>
                <Text style={{ color: theme.colors.muted, fontSize: 13 }}>
                  {tMobile(props.language, 'mobile.library.metaSource')}
                </Text>
                <View style={styles.metaValueRow}>
                  <Text
                    style={{ color: theme.colors.accent, fontSize: 13.5, fontWeight: '500', flexShrink: 1 }}
                    numberOfLines={1}
                  >
                    {item.provenance.sourceName}
                    {item.provenance.sourceArchived
                      ? ` (${tMobile(props.language, 'mobile.library.sourceArchived')})`
                      : ''}
                  </Text>
                  <Reicon name="arrowUpRight" color={theme.colors.accent} size={14} boxSize={16} />
                </View>
              </Pressable>

              <Pressable onPress={() => props.onOpenSource(item)} style={styles.metaRow}>
                <Text style={{ color: theme.colors.muted, fontSize: 13 }}>
                  {tMobile(props.language, 'mobile.library.metaRecord')}
                </Text>
                <Text
                  style={{ color: theme.colors.text, fontSize: 13.5, flexShrink: 1, textAlign: 'right' }}
                  numberOfLines={1}
                >
                  {contextLabel}
                </Text>
              </Pressable>

              <View style={styles.metaRow}>
                <Text style={{ color: theme.colors.muted, fontSize: 13 }}>
                  {tMobile(props.language, 'mobile.library.metaRole')}
                </Text>
                <Text style={{ color: theme.colors.text, fontSize: 13.5 }}>{originLabel(item, props.language)}</Text>
              </View>

              {item.caption ? (
                <View style={styles.metaRow}>
                  <Text style={{ color: theme.colors.muted, fontSize: 13 }}>
                    {tMobile(props.language, 'mobile.library.metaCaption')}
                  </Text>
                  <Text
                    style={{ color: theme.colors.textSecondary, fontSize: 13, flex: 1, textAlign: 'right' }}
                    numberOfLines={3}
                  >
                    {item.caption}
                  </Text>
                </View>
              ) : null}

              <View style={styles.metaRow}>
                <Text style={{ color: theme.colors.muted, fontSize: 13 }}>
                  {tMobile(props.language, 'mobile.library.metaAccess')}
                </Text>
                <Text style={{ color: theme.colors.successFg, fontSize: 13, fontWeight: '500' }}>
                  {tMobile(props.language, 'mobile.library.aclProtected')}
                </Text>
              </View>
            </View>
          ) : null}
        </ScrollView>
      )}

      {/* Bottom sticky action footer matching approved mockup */}
      {item && !isFullscreenPdfActive ? (
        <View
          style={[styles.footer, { borderTopColor: theme.colors.border, backgroundColor: theme.colors.background }]}
        >
          {props.canSendToBot && item.status === 'available' ? (
            <Pressable
              onPress={() => props.onSendToBot(item)}
              style={[styles.primaryBtn, { backgroundColor: theme.colors.action, borderRadius: theme.radius.pill }]}
              testID="library.detail.sendToBot"
            >
              <Reicon name="send" color={theme.colors.onAction} size={15} boxSize={18} />
              <Text style={{ color: theme.colors.onAction, fontSize: 15, fontWeight: '600' }}>
                {tMobile(props.language, 'mobile.library.sendToBotAction')}
              </Text>
            </Pressable>
          ) : null}

          <View style={styles.secondaryBtnRow}>
            <Pressable
              onPress={() => props.onOpenSource(item)}
              style={[
                styles.secondaryBtn,
                {
                  backgroundColor: theme.colors.surface,
                  borderColor: theme.colors.border,
                  borderRadius: theme.radius.pill,
                },
              ]}
              testID="library.detail.openSource"
            >
              <Reicon name="arrowUpRight" color={theme.colors.text} size={15} boxSize={18} />
              <Text style={{ color: theme.colors.text, fontSize: 13.5, fontWeight: '600' }} numberOfLines={1}>
                {tMobile(props.language, 'mobile.library.openSource')}
              </Text>
            </Pressable>

            {canShareCurrent ? (
              <Pressable
                disabled={sharing}
                onPress={() => void handleShare()}
                style={[
                  styles.secondaryBtn,
                  {
                    backgroundColor: theme.colors.surface,
                    borderColor: theme.colors.border,
                    borderRadius: theme.radius.pill,
                  },
                ]}
                testID="library.detail.shareButton"
              >
                <Reicon name="share" color={theme.colors.text} size={15} boxSize={18} />
                <Text style={{ color: theme.colors.text, fontSize: 13.5, fontWeight: '600' }} numberOfLines={1}>
                  {tMobile(props.language, 'mobile.library.shareOrSave')}
                </Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      ) : null}
      {/* Embedded fullscreen image lightbox overlay inside the same AdaptiveSheetModal (zero nested native Modal). */}
      <MobileImageLightbox
        embedded
        visible={Boolean(item && imageLightboxOpen && (localFileUri || preview?.dataUrl))}
        items={
          item && (localFileUri || preview?.dataUrl)
            ? [
                {
                  id: item.id,
                  name: item.name,
                  mimeType: item.mimeType || 'image/jpeg',
                  uri: localFileUri ?? preview?.dataUrl,
                  caption: item.caption,
                  isPreview: localFileIsPreview,
                  originalBytes: item.bytes,
                  resolveOriginalUri:
                    localFileIsPreview && canTransferDownloadLibraryItem(item, props.canDownload)
                      ? async () => {
                          const orig = await downloadBinaryToLocal(item);
                          if (orig?.uri) {
                            setLocalFileUri(orig.uri);
                            setLocalFileMeta({ name: orig.name, mimeType: orig.mimeType, transcoded: orig.transcoded });
                            setLocalFileIsPreview(false);
                          }
                          return orig?.uri ?? undefined;
                        }
                      : undefined,
                },
              ]
            : []
        }
        language={props.language}
        onClose={() => setImageLightboxOpen(false)}
      />
    </AdaptiveSheetModal>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  scrollView: { flex: 1 },
  grabberWrap: { alignItems: 'center', paddingTop: 8, paddingBottom: 2 },
  grabber: { width: 38, height: 4.5, borderRadius: 999 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  iconBtn: { width: 34, height: 34, alignItems: 'center', justifyContent: 'center' },
  scrollContent: { padding: 18, gap: 16, paddingBottom: 28 },
  fullscreenPdfScrollContent: { flex: 1, padding: 0 },
  banner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 12,
  },
  previewStage: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 18,
    padding: 14,
    minHeight: 140,
  },
  fullscreenPreviewStage: {
    flex: 1,
    borderWidth: 0,
    borderRadius: 0,
    padding: 0,
  },
  compactPdfWrap: {
    height: 380,
    borderRadius: 12,
    overflow: 'hidden',
  },
  fullscreenPdfWrap: {
    flex: 1,
  },
  centerStage: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 32,
    paddingHorizontal: 16,
  },
  sheetTopBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  sheetTab: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  tableRow: {
    flexDirection: 'row',
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  tableCell: {
    width: 112,
    paddingHorizontal: 8,
    paddingVertical: 8,
    fontSize: 12,
  },
  slideCard: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 12,
    padding: 12,
  },
  mdSwitch: {
    flexDirection: 'row',
    alignSelf: 'flex-start',
    padding: 3,
    borderRadius: 999,
    gap: 4,
  },
  mdSwitchBtn: {
    paddingHorizontal: 12,
    paddingVertical: 5,
    borderRadius: 999,
  },
  imageWrap: {
    flexGrow: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  previewImage: {
    width: 310,
    height: 300,
    borderRadius: 10,
  },
  metaSection: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 14,
    gap: 10,
  },
  metaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 14,
  },
  metaValueRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    flexShrink: 1,
  },
  footer: {
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 14,
    borderTopWidth: StyleSheet.hairlineWidth,
    gap: 10,
  },
  primaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingVertical: 13,
  },
  secondaryBtnRow: {
    flexDirection: 'row',
    gap: 10,
  },
  cancelDownloadBtn: {
    marginTop: 12,
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  secondaryBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: 11,
    paddingHorizontal: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
});
