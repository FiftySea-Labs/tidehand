import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import * as FileSystem from 'expo-file-system';
import { Image as ExpoImage } from 'expo-image';
import { ATTACHMENT_PREVIEW_CAPABILITY, VIDEO_PREVIEW_CAPABILITY } from '@tidehand/remote-protocol';
import type { MobileChatAttachment } from '../features/bots/botChatStore';
import { isVideoMedia } from '../features/media/binaryUtils';
import { getHostArtifactsDir } from '../features/media/hostMediaCache';
import { useHostSessionStore } from '../stores/remoteStores';
import { MOBILE_OVERLAY_COLORS } from '../theme/tokens';
import { useMobileTheme } from '../theme/ThemeProvider';
import { Reicon } from './Reicon';

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|heic|heif|bmp|avif|svg)$/i;

export function isVideoAttachment(att: Pick<MobileChatAttachment, 'kind' | 'mimeType' | 'name'>): boolean {
  return isVideoMedia(att.name, att.mimeType);
}

function formatAttachmentBytes(bytes?: number): string | null {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export interface CachedAttachmentUriEntry {
  uri: string;
  isPreview: boolean;
  originalBytes?: number;
}

/** Module-level host-scoped cache mapping `(hostId, attachmentId)` -> verified local file URI. */
const thumbnailUriCache = new Map<string, CachedAttachmentUriEntry>();
const inflightDownloads = new Map<string, Promise<string | undefined>>();

function thumbnailCacheKey(attachmentId: string, hostId?: string | null): string {
  return `${hostId ?? ''}\u0000${attachmentId}`;
}

export function isImageAttachment(att: Pick<MobileChatAttachment, 'kind' | 'mimeType' | 'name'>): boolean {
  if (att.kind === 'image') return true;
  if (att.mimeType?.toLowerCase().startsWith('image/')) return true;
  return IMAGE_EXT_RE.test(att.name ?? '');
}

export function cacheAttachmentThumbnailUri(
  attachmentId: string,
  localUri: string,
  hostId?: string | null,
  options?: { isPreview?: boolean; originalBytes?: number },
) {
  if (!attachmentId || !localUri) return;
  const key = thumbnailCacheKey(attachmentId, hostId);
  const existing = thumbnailUriCache.get(key);
  const nextIsPreview = options?.isPreview === true;
  // Never downgrade an already-cached original URI back to a lossy preview.
  if (existing && !existing.isPreview && nextIsPreview) {
    return;
  }
  thumbnailUriCache.set(key, {
    uri: localUri,
    isPreview: nextIsPreview,
    ...(typeof options?.originalBytes === 'number' ? { originalBytes: options.originalBytes } : {}),
  });
}

export function getCachedAttachmentEntry(
  attachmentId: string,
  hostId?: string | null,
): CachedAttachmentUriEntry | undefined {
  return thumbnailUriCache.get(thumbnailCacheKey(attachmentId, hostId));
}

export function getCachedAttachmentThumbnailUri(attachmentId: string, hostId?: string | null): string | undefined {
  return thumbnailUriCache.get(thumbnailCacheKey(attachmentId, hostId))?.uri;
}

export function clearAttachmentThumbnailCache(hostId?: string | null) {
  if (!hostId) {
    thumbnailUriCache.clear();
    inflightDownloads.clear();
    return;
  }
  const prefix = `${hostId}\u0000`;
  for (const key of thumbnailUriCache.keys()) {
    if (key.startsWith(prefix)) thumbnailUriCache.delete(key);
  }
  for (const key of inflightDownloads.keys()) {
    if (key.startsWith(prefix)) inflightDownloads.delete(key);
  }
}

async function resolveDiskCachedUri(
  attachmentId: string,
  name: string,
  hostId?: string | null,
): Promise<string | undefined> {
  const dir = getHostArtifactsDir(hostId);
  if (!dir) return undefined;
  const safeId = attachmentId.replace(/[^a-zA-Z0-9._-]/g, '_');
  const safeName = (name || 'attachment').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'attachment';
  // Prefer byte-exact original file on disk whenever already present.
  const originalCandidate = `${dir}att-${safeId}-${safeName}`;
  const origInfo = await FileSystem.getInfoAsync(originalCandidate).catch(() => null);
  if (origInfo?.exists && !origInfo.isDirectory) {
    cacheAttachmentThumbnailUri(attachmentId, originalCandidate, hostId, { isPreview: false });
    return originalCandidate;
  }
  for (const ext of ['jpg', 'png'] as const) {
    const previewCandidate = `${dir}att-prev-1024-${safeId}.${ext}`;
    const prevInfo = await FileSystem.getInfoAsync(previewCandidate).catch(() => null);
    if (prevInfo?.exists && !prevInfo.isDirectory) {
      cacheAttachmentThumbnailUri(attachmentId, previewCandidate, hostId, { isPreview: true });
      return previewCandidate;
    }
  }
  return undefined;
}

const ImageAttachmentTile = React.memo(function ImageAttachmentTile(props: {
  attachment: MobileChatAttachment;
  hostId?: string;
  single: boolean;
  variant?: 'user' | 'assistant';
  canDownload: boolean;
  onResolveUri: (att: MobileChatAttachment) => Promise<string | undefined>;
  onOpen: (att: MobileChatAttachment, resolvedUri?: string) => void;
}) {
  const { theme } = useMobileTheme();
  const cacheKey = thumbnailCacheKey(props.attachment.id, props.hostId);
  const initialUri = props.attachment.localUri ?? thumbnailUriCache.get(cacheKey)?.uri;
  const [uri, setUri] = useState<string | undefined>(initialUri);
  const [loading, setLoading] = useState(!initialUri && props.canDownload);
  const [failed, setFailed] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);

  useEffect(() => {
    if (props.attachment.localUri) {
      cacheAttachmentThumbnailUri(props.attachment.id, props.attachment.localUri, props.hostId, { isPreview: false });
      setUri(props.attachment.localUri);
      setLoading(false);
      setFailed(false);
      return;
    }
    const cached = thumbnailUriCache.get(cacheKey)?.uri;
    if (cached) {
      setUri(cached);
      setLoading(false);
      return;
    }
    if (!props.canDownload) {
      setLoading(false);
      return;
    }

    let cancelled = false;
    setLoading(true);
    setFailed(false);

    const run = async () => {
      const diskUri = await resolveDiskCachedUri(props.attachment.id, props.attachment.name, props.hostId);
      if (diskUri) return diskUri;

      let pending = inflightDownloads.get(cacheKey);
      if (!pending) {
        pending = props.onResolveUri(props.attachment).finally(() => {
          inflightDownloads.delete(cacheKey);
        });
        inflightDownloads.set(cacheKey, pending);
      }
      const fetched = await pending;
      if (fetched && !thumbnailUriCache.has(cacheKey)) {
        cacheAttachmentThumbnailUri(props.attachment.id, fetched, props.hostId, { isPreview: false });
      }
      return fetched;
    };

    void run()
      .then((nextUri) => {
        if (cancelled) return;
        if (nextUri) {
          setUri(nextUri);
        } else {
          setFailed(true);
        }
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [
    cacheKey,
    props.attachment.id,
    props.attachment.localUri,
    props.attachment.name,
    props.canDownload,
    props.hostId,
    retryNonce,
  ]);

  const isAssistantSingle = props.single && props.variant === 'assistant';
  const assistantSingleSize = useMemo(() => {
    if (!isAssistantSingle) return undefined;
    const maxW = 280;
    const w = props.attachment.width;
    const h = props.attachment.height;
    if (w && h && w > 0 && h > 0) {
      const ratio = Math.max(0.65, Math.min(2.2, w / h));
      const computedH = Math.round(Math.max(120, Math.min(260, maxW / ratio)));
      return { width: maxW, height: computedH };
    }
    return { width: maxW, height: 196 };
  }, [isAssistantSingle, props.attachment.height, props.attachment.width]);

  const tileStyle = isAssistantSingle
    ? [styles.assistantSingleThumb, assistantSingleSize]
    : props.single
      ? styles.singleThumb
      : styles.gridThumb;

  return (
    <View style={isAssistantSingle ? { maxWidth: 280, gap: 4 } : undefined}>
      <Pressable
        disabled={!props.canDownload && !uri}
        onPress={() => {
          if (failed && props.canDownload) {
            thumbnailUriCache.delete(cacheKey);
            setFailed(false);
            setRetryNonce((n) => n + 1);
            return;
          }
          props.onOpen(props.attachment, uri);
        }}
        accessibilityLabel={props.attachment.name}
        style={[
          tileStyle,
          {
            backgroundColor: theme.colors.surfaceL2,
            borderColor: theme.colors.border,
          },
        ]}
      >
        {uri && !failed ? (
          <ExpoImage
            source={{ uri }}
            style={isAssistantSingle ? assistantSingleSize : props.single ? styles.singleImg : styles.gridImg}
            contentFit={isAssistantSingle ? 'contain' : 'cover'}
            cachePolicy="memory-disk"
            recyclingKey={props.attachment.id}
            transition={120}
            onError={() => {
              thumbnailUriCache.delete(cacheKey);
              setFailed(true);
            }}
          />
        ) : loading ? (
          <View style={styles.placeholder}>
            <ActivityIndicator size="small" color={theme.colors.muted} />
          </View>
        ) : (
          <View style={styles.placeholder}>
            <Reicon
              name={failed ? 'alertCircle' : 'image'}
              color={failed ? theme.colors.danger : theme.colors.muted}
              size={20}
              boxSize={24}
            />
            <Text
              style={{ color: theme.colors.muted, fontSize: 11, marginTop: 4, paddingHorizontal: 8 }}
              numberOfLines={1}
            >
              {props.attachment.name}
            </Text>
          </View>
        )}
      </Pressable>
      {isAssistantSingle && props.attachment.caption ? (
        <Text style={{ color: theme.colors.muted, fontSize: 11.5 }} numberOfLines={2}>
          {props.attachment.caption}
        </Text>
      ) : null}
    </View>
  );
});

const VideoAttachmentTile = React.memo(function VideoAttachmentTile(props: {
  attachment: MobileChatAttachment;
  hostId?: string;
  canDownload: boolean;
  supportsPoster: boolean;
  onResolvePosterUri: (att: MobileChatAttachment) => Promise<string | undefined>;
  onOpen: (att: MobileChatAttachment, resolvedUri?: string) => void;
}) {
  const { theme } = useMobileTheme();
  const posterKey = thumbnailCacheKey(`vidposter:${props.attachment.id}`, props.hostId);
  const [posterUri, setPosterUri] = useState<string | undefined>(() => thumbnailUriCache.get(posterKey)?.uri);
  const resolveRef = useRef(props.onResolvePosterUri);
  resolveRef.current = props.onResolvePosterUri;
  const lastTapAtRef = useRef(0);

  useEffect(() => {
    const cached = thumbnailUriCache.get(posterKey)?.uri;
    if (cached) {
      setPosterUri(cached);
      return;
    }
    if (!props.canDownload || !props.supportsPoster) return;
    let cancelled = false;
    const run = async (): Promise<string | undefined> => {
      const dir = getHostArtifactsDir(props.hostId);
      if (dir) {
        const safeId = props.attachment.id.replace(/[^a-zA-Z0-9._-]/g, '_');
        const diskPoster = `${dir}att-prev-512-${safeId}.jpg`;
        const info = await FileSystem.getInfoAsync(diskPoster).catch(() => null);
        if (info?.exists && !info.isDirectory) {
          thumbnailUriCache.set(posterKey, { uri: diskPoster, isPreview: true });
          return diskPoster;
        }
      }
      let pending = inflightDownloads.get(posterKey);
      if (!pending) {
        pending = resolveRef.current(props.attachment).finally(() => {
          inflightDownloads.delete(posterKey);
        });
        inflightDownloads.set(posterKey, pending);
      }
      const fetched = await pending;
      if (fetched) {
        thumbnailUriCache.set(posterKey, { uri: fetched, isPreview: true });
      }
      return fetched;
    };

    void run()
      .then((nextUri) => {
        if (!cancelled && nextUri) setPosterUri(nextUri);
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [posterKey, props.attachment, props.canDownload, props.hostId, props.supportsPoster]);

  const sizeText = formatAttachmentBytes(props.attachment.bytes);

  return (
    <Pressable
      disabled={!props.canDownload && !props.attachment.localUri}
      onPress={() => {
        const now = Date.now();
        if (now - lastTapAtRef.current < 450) return;
        lastTapAtRef.current = now;
        props.onOpen(props.attachment, props.attachment.localUri);
      }}
      accessibilityLabel={props.attachment.name}
      style={[
        styles.videoCard,
        {
          backgroundColor: theme.colors.surfaceL2,
          borderColor: theme.colors.border,
        },
      ]}
    >
      {posterUri ? (
        <ExpoImage
          source={{ uri: posterUri }}
          style={StyleSheet.absoluteFill}
          contentFit="cover"
          cachePolicy="memory-disk"
          recyclingKey={`vidposter:${props.attachment.id}`}
          transition={120}
          onError={() => {
            thumbnailUriCache.delete(posterKey);
            setPosterUri(undefined);
          }}
        />
      ) : null}
      <View style={styles.videoPlayBadge}>
        <Reicon name="play" color={MOBILE_OVERLAY_COLORS.onCameraOverlay} size={18} boxSize={22} />
      </View>
      <View
        style={[styles.videoMetaBar, posterUri ? { backgroundColor: MOBILE_OVERLAY_COLORS.cameraOverlayStrong } : null]}
      >
        <Reicon
          name="film"
          color={posterUri ? MOBILE_OVERLAY_COLORS.onCameraOverlay : theme.colors.muted}
          size={12}
          boxSize={14}
        />
        <Text
          style={{
            color: posterUri ? MOBILE_OVERLAY_COLORS.onCameraOverlay : theme.colors.text,
            fontSize: 11.5,
            fontWeight: '500',
            flex: 1,
          }}
          numberOfLines={1}
        >
          {props.attachment.name}
        </Text>
        {sizeText ? (
          <Text
            style={{
              color: posterUri ? MOBILE_OVERLAY_COLORS.onCameraOverlay : theme.colors.muted,
              fontSize: 10.5,
              fontVariant: ['tabular-nums'],
            }}
          >
            {sizeText}
          </Text>
        ) : null}
      </View>
    </Pressable>
  );
});

/**
 * Renders image attachments as crisp rounded thumbnails (with local caching & tap-to-preview)
 * and non-image attachments as compact file pills inside chat bubbles.
 */
export const ChatAttachmentGallery = React.memo(function ChatAttachmentGallery(props: {
  attachments: readonly MobileChatAttachment[];
  hostId?: string;
  variant?: 'user' | 'assistant';
  canDownload: boolean;
  onResolveImageUri: (att: MobileChatAttachment) => Promise<string | undefined>;
  onOpenAttachment: (
    att: MobileChatAttachment,
    resolvedUri?: string,
    siblingImages?: readonly MobileChatAttachment[],
  ) => void;
}) {
  const { theme } = useMobileTheme();
  const activeHostId = useHostSessionStore((s) => s.activeHost?.hostId);
  const supportsVideoPoster = useHostSessionStore(
    (s) => s.hostCapabilities.has(ATTACHMENT_PREVIEW_CAPABILITY) && s.hostCapabilities.has(VIDEO_PREVIEW_CAPABILITY),
  );
  const effectiveHostId = props.hostId ?? activeHostId;
  const images = useMemo(() => props.attachments.filter((att) => isImageAttachment(att)), [props.attachments]);
  const videos = useMemo(
    () => props.attachments.filter((att) => !isImageAttachment(att) && isVideoAttachment(att)),
    [props.attachments],
  );
  const files = useMemo(
    () => props.attachments.filter((att) => !isImageAttachment(att) && !isVideoAttachment(att)),
    [props.attachments],
  );

  return (
    <View style={styles.container}>
      {images.length > 0 ? (
        <View style={styles.imageRow}>
          {images.map((att) => (
            <ImageAttachmentTile
              key={att.id}
              attachment={att}
              hostId={effectiveHostId}
              single={images.length === 1}
              variant={props.variant}
              canDownload={props.canDownload}
              onResolveUri={props.onResolveImageUri}
              onOpen={(opened, resolvedUri) => props.onOpenAttachment(opened, resolvedUri, images)}
            />
          ))}
        </View>
      ) : null}

      {videos.length > 0 ? (
        <View style={styles.imageRow}>
          {videos.map((att) => (
            <VideoAttachmentTile
              key={att.id}
              attachment={att}
              hostId={effectiveHostId}
              canDownload={props.canDownload}
              supportsPoster={supportsVideoPoster}
              onResolvePosterUri={props.onResolveImageUri}
              onOpen={(opened, resolvedUri) => props.onOpenAttachment(opened, resolvedUri)}
            />
          ))}
        </View>
      ) : null}

      {files.length > 0 ? (
        <View style={styles.fileRow}>
          {files.map((att) => (
            <Pressable
              key={att.id}
              disabled={!props.canDownload}
              onPress={() => props.onOpenAttachment(att)}
              style={[styles.fileChip, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
            >
              <Reicon
                name="fileText"
                color={props.canDownload ? theme.colors.accent : theme.colors.muted}
                size={12}
                boxSize={14}
              />
              <Text style={{ color: theme.colors.textSecondary, fontSize: 11.5 }} numberOfLines={1}>
                {att.name}
              </Text>
            </Pressable>
          ))}
        </View>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  container: {
    gap: 8,
  },
  imageRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  singleThumb: {
    width: 196,
    height: 148,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  assistantSingleThumb: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  singleImg: {
    width: 196,
    height: 148,
  },
  gridThumb: {
    width: 96,
    height: 96,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  gridImg: {
    width: 96,
    height: 96,
  },
  placeholder: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  videoCard: {
    width: 196,
    height: 124,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
    paddingBottom: 26,
  },
  videoPlayBadge: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: MOBILE_OVERLAY_COLORS.cameraOverlayStrong,
    alignItems: 'center',
    justifyContent: 'center',
  },
  videoMetaBar: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  fileRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  fileChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    maxWidth: 240,
  },
});
