import React, { useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import * as FileSystem from 'expo-file-system';
import { Image as ExpoImage } from 'expo-image';
import type { MobileChatAttachment } from '../features/bots/botChatStore';
import { getHostArtifactsDir } from '../features/media/hostMediaCache';
import { useHostSessionStore } from '../stores/remoteStores';
import { useMobileTheme } from '../theme/ThemeProvider';
import { Reicon } from './Reicon';

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|heic|heif|bmp|avif)$/i;

/** Module-level host-scoped cache mapping `(hostId, attachmentId)` -> verified local file URI. */
const thumbnailUriCache = new Map<string, string>();
const inflightDownloads = new Map<string, Promise<string | undefined>>();

function thumbnailCacheKey(attachmentId: string, hostId?: string | null): string {
  return `${hostId ?? ''}\u0000${attachmentId}`;
}

export function isImageAttachment(att: Pick<MobileChatAttachment, 'kind' | 'mimeType' | 'name'>): boolean {
  if (att.kind === 'image') return true;
  if (att.mimeType && att.mimeType.toLowerCase().startsWith('image/')) return true;
  return IMAGE_EXT_RE.test(att.name ?? '');
}

export function cacheAttachmentThumbnailUri(attachmentId: string, localUri: string, hostId?: string | null) {
  if (attachmentId && localUri) {
    thumbnailUriCache.set(thumbnailCacheKey(attachmentId, hostId), localUri);
  }
}

export function getCachedAttachmentThumbnailUri(attachmentId: string, hostId?: string | null): string | undefined {
  return thumbnailUriCache.get(thumbnailCacheKey(attachmentId, hostId));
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
  const safeName = (name || 'attachment').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'attachment';
  const candidate = `${dir}att-${attachmentId.replace(/[^a-zA-Z0-9._-]/g, '_')}-${safeName}`;
  const info = await FileSystem.getInfoAsync(candidate).catch(() => null);
  if (info?.exists && !info.isDirectory) {
    thumbnailUriCache.set(thumbnailCacheKey(attachmentId, hostId), candidate);
    return candidate;
  }
  return undefined;
}

const ImageAttachmentTile = React.memo(function ImageAttachmentTile(props: {
  attachment: MobileChatAttachment;
  hostId?: string;
  single: boolean;
  canDownload: boolean;
  onResolveUri: (att: MobileChatAttachment) => Promise<string | undefined>;
  onOpen: (att: MobileChatAttachment, resolvedUri?: string) => void;
}) {
  const { theme } = useMobileTheme();
  const cacheKey = thumbnailCacheKey(props.attachment.id, props.hostId);
  const initialUri = props.attachment.localUri ?? thumbnailUriCache.get(cacheKey);
  const [uri, setUri] = useState<string | undefined>(initialUri);
  const [loading, setLoading] = useState(!initialUri && props.canDownload);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (props.attachment.localUri) {
      thumbnailUriCache.set(cacheKey, props.attachment.localUri);
      setUri(props.attachment.localUri);
      setLoading(false);
      setFailed(false);
      return;
    }
    const cached = thumbnailUriCache.get(cacheKey);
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
      if (fetched) thumbnailUriCache.set(cacheKey, fetched);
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
  ]);

  const tileStyle = props.single ? styles.singleThumb : styles.gridThumb;

  return (
    <Pressable
      disabled={!props.canDownload && !uri}
      onPress={() => props.onOpen(props.attachment, uri)}
      accessibilityLabel={props.attachment.name}
      style={[
        tileStyle,
        {
          backgroundColor: theme.colors.surface,
          borderColor: theme.colors.border,
        },
      ]}
    >
      {uri && !failed ? (
        <ExpoImage
          source={{ uri }}
          style={props.single ? styles.singleImg : styles.gridImg}
          contentFit="cover"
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
          <Reicon name="image" color={theme.colors.muted} size={20} boxSize={24} />
          <Text
            style={{ color: theme.colors.muted, fontSize: 11, marginTop: 4, paddingHorizontal: 8 }}
            numberOfLines={1}
          >
            {props.attachment.name}
          </Text>
        </View>
      )}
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
  canDownload: boolean;
  onResolveImageUri: (att: MobileChatAttachment) => Promise<string | undefined>;
  onOpenAttachment: (att: MobileChatAttachment, resolvedUri?: string) => void;
}) {
  const { theme } = useMobileTheme();
  const activeHostId = useHostSessionStore((s) => s.activeHost?.hostId);
  const effectiveHostId = props.hostId ?? activeHostId;
  const images = useMemo(() => props.attachments.filter((att) => isImageAttachment(att)), [props.attachments]);
  const files = useMemo(() => props.attachments.filter((att) => !isImageAttachment(att)), [props.attachments]);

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
              canDownload={props.canDownload}
              onResolveUri={props.onResolveImageUri}
              onOpen={props.onOpenAttachment}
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
