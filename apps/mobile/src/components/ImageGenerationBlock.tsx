import { useCallback, useEffect, useRef, useState } from 'react';
import { Animated, Pressable, StyleSheet, Text, View } from 'react-native';
import { Image as ExpoImage } from 'expo-image';
import { useRemoteActions } from '../context/RemoteAppContext';
import { formatRemoteErrorMessage } from '../features/security/aclPermissions';
import { tMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { SimpleMediaPreviewModal, type MobileArtifactPreviewPayload } from './rich-content/SimpleMediaPreviewModal';
import { Reicon } from './Reicon';

export interface MobileImageGenerationBlockData {
  id: string;
  kind: 'image_generation';
  status: 'generating' | 'completed' | 'failed' | 'interrupted';
  prompt?: string;
  aspectRatio?: 'square' | 'landscape' | 'portrait';
  width?: number;
  height?: number;
  attachment?: {
    id: string;
    name: string;
    mimeType?: string;
    bytes?: number;
    owner?: { kind: 'bot' | 'flow'; id: string };
  };
  error?: string;
  startedAt?: number;
  completedAt?: number;
}

const DOT_ROWS = 5;
const DOT_COLS = 7;

function formatBytesCompact(bytes?: number): string | null {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function resolveAspectRatioNumber(aspectRatio?: string, width?: number, height?: number): number {
  if (width && height && width > 0 && height > 0) {
    return Math.min(2, Math.max(0.55, width / height));
  }
  if (aspectRatio === 'landscape') return 4 / 3;
  if (aspectRatio === 'portrait') return 3 / 4;
  return 1;
}

/**
 * Minimalist Codex image-generation block for Mobile (BUG-3 fix):
 * - `generating`: flat neutral aspect-ratio frame (zero gradients) with 7x5
 *   pulsing dot matrix respecting `reduceMotion` + elapsed timer;
 * - `completed`: downloads via E2EE `attachment-download-v1`, caches locally,
 *   renders full image with tap-to-lightbox zoom/share via `ArtifactPreviewModal`;
 * - `failed` / `interrupted`: restrained single-line status banner.
 */
export function MobileImageGenerationBlock(props: {
  block: MobileImageGenerationBlockData;
  language: MobileLanguage;
  canDownload: boolean;
  onDownloadAttachment: (
    attachmentId: string,
    owner?: { kind: 'bot' | 'flow'; id: string },
    onProgress?: (percent: number) => void,
  ) => Promise<{ name: string; mimeType: string; bytes: Uint8Array; sha256: string; localUri?: string }>;
}) {
  const { theme } = useMobileTheme();
  const { downloadAttachmentPreview } = useRemoteActions();
  const { block, language } = props;
  const [elapsedSec, setElapsedSec] = useState(0);
  const [localUri, setLocalUri] = useState<string | null>(null);
  const [isPreviewUri, setIsPreviewUri] = useState(false);
  const [originalBytes, setOriginalBytes] = useState<number | undefined>(block.attachment?.bytes);
  const [loadingPct, setLoadingPct] = useState<number | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [lightbox, setLightbox] = useState<MobileArtifactPreviewPayload | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [decodeError, setDecodeError] = useState(false);
  const pulse = useRef(new Animated.Value(0.35)).current;

  useEffect(() => {
    setDecodeError(false);
  }, [localUri, reloadNonce]);

  const attachmentId = block.attachment?.id;
  const aspectRatio = resolveAspectRatioNumber(block.aspectRatio, block.width, block.height);

  // Elapsed timer while generating.
  useEffect(() => {
    if (block.status !== 'generating') return;
    const base = block.startedAt ?? Date.now();
    const update = () => setElapsedSec(Math.max(0, Math.floor((Date.now() - base) / 1000)));
    update();
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, [block.status, block.startedAt]);

  // Subtle flat dot-matrix pulse animation respecting reduceMotion.
  useEffect(() => {
    if (block.status !== 'generating' || theme.reduceMotion) {
      pulse.setValue(0.55);
      return;
    }
    const anim = Animated.loop(
      Animated.sequence([
        Animated.timing(pulse, { toValue: 0.9, duration: 900, useNativeDriver: true }),
        Animated.timing(pulse, { toValue: 0.3, duration: 900, useNativeDriver: true }),
      ]),
    );
    anim.start();
    return () => anim.stop();
  }, [block.status, pulse, theme.reduceMotion]);

  const handleResolveOriginalUri = useCallback(async (): Promise<string | undefined> => {
    if (!attachmentId || !props.canDownload) return undefined;
    const res = await props.onDownloadAttachment(attachmentId, block.attachment?.owner);
    if (res.localUri) {
      setLocalUri(res.localUri);
      setIsPreviewUri(false);
      setOriginalBytes(res.bytes.byteLength);
    }
    return res.localUri;
  }, [attachmentId, block.attachment?.owner, props]);

  // Automatic E2EE fast preview fetch (or chunked original fallback) when generation completes.
  useEffect(() => {
    if (block.status !== 'completed' || !attachmentId || !props.canDownload) return;
    let cancelled = false;
    setLoadError(null);
    setLoadingPct(0);
    const load = async () => {
      const prev = await downloadAttachmentPreview(attachmentId, block.attachment?.owner, {
        nameHint: block.attachment?.name,
      });
      if (cancelled) return;
      if (prev.localUri) {
        setLocalUri(prev.localUri);
        setIsPreviewUri(prev.preview);
        setOriginalBytes(prev.originalBytes || block.attachment?.bytes);
        return;
      }
      const res = await props.onDownloadAttachment(attachmentId, block.attachment?.owner, (pct) => {
        if (!cancelled) setLoadingPct(pct);
      });
      if (cancelled) return;
      if (res.localUri) {
        setLocalUri(res.localUri);
        setIsPreviewUri(false);
        setOriginalBytes(res.bytes.byteLength);
      } else {
        setLoadError(tMobile(language, 'mobile.bots.imageCacheUnavailable'));
      }
    };
    void load()
      .catch((err) => {
        if (!cancelled) setLoadError(formatRemoteErrorMessage(err, language));
      })
      .finally(() => {
        if (!cancelled) setLoadingPct(null);
      });
    return () => {
      cancelled = true;
    };
  }, [
    attachmentId,
    block.attachment?.bytes,
    block.attachment?.name,
    block.attachment?.owner,
    block.status,
    downloadAttachmentPreview,
    language,
    props.canDownload,
    props.onDownloadAttachment,
    reloadNonce,
  ]);

  if (block.status === 'failed' || block.status === 'interrupted') {
    return (
      <View
        style={[styles.statusRow, { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.border }]}
        testID={`imageGen.${block.id}.${block.status}`}
      >
        <Reicon name="alertCircle" color={theme.colors.danger} size={15} boxSize={18} />
        <Text style={{ color: theme.colors.textSecondary, fontSize: 13, flex: 1 }}>
          {block.status === 'interrupted'
            ? tMobile(language, 'mobile.bots.imageGenerationInterrupted')
            : block.error || tMobile(language, 'mobile.bots.imageGenerationFailed')}
        </Text>
      </View>
    );
  }

  if (block.status === 'generating') {
    return (
      <View
        style={[
          styles.frame,
          {
            aspectRatio,
            backgroundColor: theme.colors.surfaceL2,
            borderColor: theme.colors.border,
          },
        ]}
        testID={`imageGen.${block.id}.generating`}
      >
        <Animated.View style={[styles.dotGrid, { opacity: pulse }]}>
          {Array.from({ length: DOT_ROWS }).map((_, r) => (
            <View key={r} style={styles.dotRow}>
              {Array.from({ length: DOT_COLS }).map((__, c) => (
                <View key={c} style={[styles.dotCell, { backgroundColor: theme.colors.muted }]} />
              ))}
            </View>
          ))}
        </Animated.View>
        <View
          style={[styles.centerPill, { backgroundColor: theme.colors.surfaceL3, borderColor: theme.colors.border }]}
        >
          <Text style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '600', fontVariant: ['tabular-nums'] }}>
            {tMobile(language, 'mobile.bots.generatingImageS', { elapsedSec })}
          </Text>
        </View>
      </View>
    );
  }

  const metaLine = [
    block.width && block.height ? `${block.width}×${block.height}` : null,
    formatBytesCompact(block.attachment?.bytes),
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <View style={{ gap: 6 }} testID={`imageGen.${block.id}.completed`}>
      {localUri && !decodeError ? (
        <Pressable
          onPress={() =>
            setLightbox({
              name: block.attachment?.name ?? `generated-${block.id}.png`,
              mimeType: block.attachment?.mimeType ?? 'image/png',
              kind: 'image',
              localUri,
              width: block.width,
              height: block.height,
              isPreview: isPreviewUri,
              originalBytes,
              resolveOriginalUri: isPreviewUri ? handleResolveOriginalUri : undefined,
            })
          }
          style={[
            styles.imageFrame,
            {
              aspectRatio,
              backgroundColor: theme.colors.quiet,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <ExpoImage
            source={{ uri: localUri }}
            style={styles.fullImage}
            contentFit="cover"
            cachePolicy="memory-disk"
            onError={() => setDecodeError(true)}
          />
        </Pressable>
      ) : (
        <View
          style={[
            styles.frame,
            {
              aspectRatio,
              backgroundColor: theme.colors.quiet,
              borderColor: theme.colors.border,
            },
          ]}
        >
          {!props.canDownload ? (
            <Text style={{ color: theme.colors.muted, fontSize: 13, textAlign: 'center', paddingHorizontal: 16 }}>
              {tMobile(language, 'mobile.bots.upgradeMacHostOrEnable')}
            </Text>
          ) : decodeError || loadError ? (
            <View style={{ alignItems: 'center', gap: 10, paddingHorizontal: 16 }}>
              <Text style={{ color: theme.colors.dangerFg, fontSize: 12.5, textAlign: 'center' }}>
                {decodeError ? tMobile(language, 'common.media.imageDecodeFailed') : loadError}
              </Text>
              <Pressable
                onPress={() => {
                  setDecodeError(false);
                  setReloadNonce((n) => n + 1);
                }}
                style={[styles.retryPill, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
              >
                <Text style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '600' }}>
                  {tMobile(language, 'mobile.bots.retry')}
                </Text>
              </Pressable>
            </View>
          ) : (
            <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5, fontWeight: '500' }}>
              {tMobile(language, 'mobile.bots.loadingImage', { loadingPct0: loadingPct ?? 0 })}
            </Text>
          )}
        </View>
      )}

      {metaLine ? (
        <Text style={{ color: theme.colors.muted, fontSize: 11.5, fontVariant: ['tabular-nums'] }}>{metaLine}</Text>
      ) : null}

      <SimpleMediaPreviewModal payload={lightbox} language={language} onClose={() => setLightbox(null)} />
    </View>
  );
}

const styles = StyleSheet.create({
  frame: {
    width: '100%',
    maxWidth: 320,
    borderRadius: 16,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
    position: 'relative',
  },
  imageFrame: {
    width: '100%',
    maxWidth: 320,
    borderRadius: 16,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  fullImage: {
    width: '100%',
    height: '100%',
  },
  dotGrid: {
    gap: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  dotRow: {
    flexDirection: 'row',
    gap: 14,
  },
  dotCell: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  centerPill: {
    position: 'absolute',
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  statusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  retryPill: {
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
});
