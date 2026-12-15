import { useCallback, useEffect, useRef, useState } from 'react';
import * as FileSystem from 'expo-file-system';
import { RemoteProtocolError } from '@tidehand/remote-protocol';
import type { MobileArtifactPreviewPayload } from '../../components/ArtifactPreviewModal';
import {
  cacheAttachmentThumbnailUri,
  getCachedAttachmentEntry,
  getCachedAttachmentThumbnailUri,
} from '../../components/ChatAttachmentGallery';
import type { MobileGalleryImageItem } from '../../components/rich-content/MobileImageLightbox';
import type { MobileLanguage } from '../../i18n';
import { tMobile } from '../../i18n';
import type { MobileChatAttachment } from '../bots/botChatStore';
import { classifyArtifactPreviewKind, isVideoMedia, uint8ArrayToBase64 } from '../media/binaryUtils';
import { getHostArtifactsDir } from '../media/hostMediaCache';
import { formatRemoteErrorMessage } from '../security/aclPermissions';

type DownloadAttachmentFn = (
  attachmentId: string,
  owner?: { kind: 'bot' | 'flow'; id: string },
  onProgress?: (percent: number) => void,
  options?: {
    nameHint?: string;
    mimeHint?: string;
    variant?: 'original' | 'playable_mp4';
    preferCachedFile?: boolean;
    signal?: AbortSignal;
    onDetailedProgress?: (details: {
      percent: number;
      receivedChunks: number;
      totalChunks: number;
      downloadedBytes: number;
      totalBytes: number;
    }) => void;
  },
) => Promise<{
  name: string;
  mimeType: string;
  bytes: Uint8Array;
  sha256: string;
  localUri?: string;
  originalBytes?: number;
  transcoded?: boolean;
  cached?: boolean;
}>;

type DownloadAttachmentPreviewFn = (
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

/**
 * Resolves thumbnail URIs and opens full-screen previews for attachments inside group chat transcripts.
 */
export function useGroupAttachmentPreview(params: {
  activeHostId: string | undefined;
  allowDownloadAttach: boolean;
  language: MobileLanguage;
  downloadAttachment: DownloadAttachmentFn;
  downloadAttachmentPreview?: DownloadAttachmentPreviewFn;
  flashNotice: (text: string) => void;
}) {
  const { activeHostId, allowDownloadAttach, language, downloadAttachment, downloadAttachmentPreview, flashNotice } =
    params;
  const [artifactPreview, setArtifactPreview] = useState<MobileArtifactPreviewPayload | null>(null);
  const activeDownloadRef = useRef<AbortController | null>(null);

  useEffect(
    () => () => {
      activeDownloadRef.current?.abort();
      activeDownloadRef.current = null;
    },
    [],
  );

  const resolveOriginalImageUri = useCallback(
    async (att: MobileChatAttachment): Promise<string | undefined> => {
      if (att.localUri) return att.localUri;
      const cached = getCachedAttachmentEntry(att.id, activeHostId);
      if (cached && !cached.isPreview) return cached.uri;
      if (!allowDownloadAttach) return undefined;
      try {
        const owner = att.owner ?? (att.botId ? { kind: 'bot' as const, id: att.botId } : undefined);
        const downloaded = await downloadAttachment(att.id, owner);
        if (downloaded.localUri) {
          cacheAttachmentThumbnailUri(att.id, downloaded.localUri, activeHostId, {
            isPreview: false,
            originalBytes: downloaded.bytes.byteLength,
          });
          return downloaded.localUri;
        }
        const dir = getHostArtifactsDir(activeHostId);
        if (!dir) return undefined;
        await FileSystem.makeDirectoryAsync(dir, { intermediates: true }).catch(() => {});
        const safeName = (downloaded.name || att.name || 'image').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80);
        const target = `${dir}att-${att.id.replace(/[^a-zA-Z0-9._-]/g, '_')}-${safeName}`;
        await FileSystem.writeAsStringAsync(target, uint8ArrayToBase64(downloaded.bytes), {
          encoding: FileSystem.EncodingType.Base64,
        });
        cacheAttachmentThumbnailUri(att.id, target, activeHostId, {
          isPreview: false,
          originalBytes: downloaded.bytes.byteLength,
        });
        return target;
      } catch {
        return undefined;
      }
    },
    [activeHostId, allowDownloadAttach, downloadAttachment],
  );

  const resolveImageUri = useCallback(
    async (att: MobileChatAttachment): Promise<string | undefined> => {
      if (isVideoMedia(att.name, att.mimeType)) {
        if (!allowDownloadAttach || !downloadAttachmentPreview) return undefined;
        try {
          const owner = att.owner ?? (att.botId ? { kind: 'bot' as const, id: att.botId } : undefined);
          const prev = await downloadAttachmentPreview(att.id, owner, { maxEdge: 512, nameHint: att.name });
          return prev?.localUri;
        } catch {
          return undefined;
        }
      }
      if (att.localUri) return att.localUri;
      const cached = getCachedAttachmentThumbnailUri(att.id, activeHostId);
      if (cached) return cached;
      if (!allowDownloadAttach) return undefined;
      try {
        const owner = att.owner ?? (att.botId ? { kind: 'bot' as const, id: att.botId } : undefined);
        if (downloadAttachmentPreview) {
          const prev = await downloadAttachmentPreview(att.id, owner, { nameHint: att.name });
          if (prev.localUri) {
            cacheAttachmentThumbnailUri(att.id, prev.localUri, activeHostId, {
              isPreview: prev.preview,
              originalBytes: prev.originalBytes || att.bytes,
            });
            return prev.localUri;
          }
        }
        return resolveOriginalImageUri(att);
      } catch {
        return undefined;
      }
    },
    [activeHostId, allowDownloadAttach, downloadAttachmentPreview, resolveOriginalImageUri],
  );

  const openAttachment = useCallback(
    async (att: MobileChatAttachment, resolvedUri?: string, siblingImages?: readonly MobileChatAttachment[]) => {
      const buildImageGallery = (
        activeAttachment: MobileChatAttachment,
        activeUri: string,
        svgText?: string,
      ): { gallery?: MobileGalleryImageItem[]; initialIndex?: number } => {
        if (!siblingImages || siblingImages.length <= 1) return {};
        const gallery: MobileGalleryImageItem[] = siblingImages.map((item) => {
          const isCurrent = item.id === activeAttachment.id;
          const cachedEntry = getCachedAttachmentEntry(item.id, activeHostId);
          const knownUri = isCurrent ? activeUri : (item.localUri ?? cachedEntry?.uri);
          const alreadyOriginal = Boolean(item.localUri || (cachedEntry && !cachedEntry.isPreview));
          const itemIsPreview = !alreadyOriginal && Boolean(cachedEntry?.isPreview);
          return {
            id: item.id,
            name: item.name,
            mimeType: item.mimeType || 'image/jpeg',
            uri: knownUri,
            caption: item.caption,
            width: item.width,
            height: item.height,
            isPreview: itemIsPreview,
            originalBytes: cachedEntry?.originalBytes ?? item.bytes,
            ...(isCurrent && svgText ? { svgText } : {}),
            resolveUri: knownUri
              ? undefined
              : async () => {
                  const uri = await resolveImageUri(item);
                  if (!uri) return undefined;
                  const entry = getCachedAttachmentEntry(item.id, activeHostId);
                  return {
                    uri,
                    isPreview: Boolean(entry?.isPreview),
                    originalBytes: entry?.originalBytes ?? item.bytes,
                  };
                },
            resolveOriginalUri:
              allowDownloadAttach && !alreadyOriginal ? () => resolveOriginalImageUri(item) : undefined,
          };
        });
        const idx = siblingImages.findIndex((item) => item.id === activeAttachment.id);
        return { gallery, initialIndex: idx >= 0 ? idx : 0 };
      };

      const mimeType = att.mimeType || 'application/octet-stream';
      const kind = classifyArtifactPreviewKind(att.name, mimeType);
      const isSvg = mimeType.toLowerCase() === 'image/svg+xml' || /\.svg$/i.test(att.name ?? '');
      if (resolvedUri && kind === 'image') {
        const cachedEntry = getCachedAttachmentEntry(att.id, activeHostId);
        const currentIsPreview = !att.localUri && Boolean(cachedEntry?.isPreview);
        let svgText: string | undefined;
        if (isSvg) {
          svgText = await FileSystem.readAsStringAsync(resolvedUri, {
            encoding: FileSystem.EncodingType.UTF8,
          }).catch(() => undefined);
          if (svgText && svgText.length > 512 * 1024) svgText = undefined;
        }
        const galleryMeta = buildImageGallery(att, resolvedUri, svgText);
        setArtifactPreview({
          name: att.name,
          mimeType,
          kind,
          text: svgText,
          localUri: resolvedUri,
          caption: att.caption,
          width: att.width,
          height: att.height,
          isPreview: currentIsPreview,
          originalBytes: cachedEntry?.originalBytes ?? att.bytes,
          resolveOriginalUri: allowDownloadAttach && currentIsPreview ? () => resolveOriginalImageUri(att) : undefined,
          ...galleryMeta,
        });
        return;
      }
      if (!allowDownloadAttach) {
        flashNotice(tMobile(language, 'mobile.bots.upgradeMacHostOrEnable'));
        return;
      }
      const isVideo = kind === 'video';
      const preferCachedFile = isVideo || kind === 'pdf' || kind === 'image' || kind === 'binary';

      activeDownloadRef.current?.abort();
      const controller = new AbortController();
      activeDownloadRef.current = controller;

      const baseLoadingPayload: MobileArtifactPreviewPayload = {
        name: att.name,
        mimeType,
        kind,
        loading: true,
        downloadPhase: isVideo ? 'preparing' : 'downloading',
        totalBytes: att.bytes,
        onCancel: () => controller.abort(),
      };
      setArtifactPreview(baseLoadingPayload);

      try {
        const owner = att.owner ?? (att.botId ? { kind: 'bot' as const, id: att.botId } : undefined);
        const downloaded = await downloadAttachment(att.id, owner, undefined, {
          nameHint: att.name,
          mimeHint: mimeType,
          variant: isVideo ? 'playable_mp4' : undefined,
          preferCachedFile,
          signal: controller.signal,
          onDetailedProgress: (details) => {
            if (controller.signal.aborted) return;
            setArtifactPreview({
              ...baseLoadingPayload,
              downloadPhase: 'downloading',
              downloadPercent: details.percent,
              downloadedBytes: details.downloadedBytes,
              totalBytes: details.totalBytes || att.bytes,
            });
          },
        });
        if (controller.signal.aborted) return;
        let localUri = downloaded.localUri;
        if (!localUri) {
          const dir = getHostArtifactsDir(activeHostId);
          if (dir) {
            await FileSystem.makeDirectoryAsync(dir, { intermediates: true }).catch(() => {
              // Best-effort cache directory creation.
            });
            const safeName = (downloaded.name || att.name || 'attachment')
              .replace(/[^a-zA-Z0-9._-]/g, '_')
              .slice(0, 80);
            const target = `${dir}att-${att.id.replace(/[^a-zA-Z0-9._-]/g, '_')}-${safeName}`;
            await FileSystem.writeAsStringAsync(target, uint8ArrayToBase64(downloaded.bytes), {
              encoding: FileSystem.EncodingType.Base64,
            });
            localUri = target;
          }
        }
        if (kind === 'image' && localUri) {
          cacheAttachmentThumbnailUri(att.id, localUri, activeHostId);
        }
        const resolvedMime = downloaded.mimeType || mimeType;
        const resolvedKind = classifyArtifactPreviewKind(downloaded.name || att.name, resolvedMime);
        const resolvedIsSvg =
          resolvedMime.toLowerCase() === 'image/svg+xml' || /\.svg$/i.test(downloaded.name || att.name || '');
        const shouldDecodeText =
          resolvedKind === 'text' ||
          resolvedKind === 'html' ||
          (resolvedIsSvg && downloaded.bytes.byteLength <= 512 * 1024);
        const text =
          shouldDecodeText && downloaded.bytes.byteLength > 0
            ? new TextDecoder('utf-8', { fatal: false }).decode(downloaded.bytes)
            : shouldDecodeText && localUri
              ? await FileSystem.readAsStringAsync(localUri, { encoding: FileSystem.EncodingType.UTF8 }).catch(
                  () => undefined,
                )
              : undefined;
        const galleryMeta =
          resolvedKind === 'image' && localUri
            ? buildImageGallery(att, localUri, resolvedIsSvg ? text : undefined)
            : {};
        setArtifactPreview({
          name: downloaded.name || att.name,
          mimeType: resolvedMime,
          kind: resolvedKind,
          text,
          localUri,
          caption: att.caption,
          width: att.width,
          height: att.height,
          isTranscoded: downloaded.transcoded,
          originalBytes: downloaded.originalBytes ?? att.bytes,
          ...galleryMeta,
        });
      } catch (err) {
        if (controller.signal.aborted || (err instanceof RemoteProtocolError && err.code === 'TRANSFER_CANCELLED')) {
          return;
        }
        const msg = formatRemoteErrorMessage(err, language);
        setArtifactPreview({
          name: att.name,
          mimeType,
          kind,
          loading: false,
          errorText: msg,
          onRetry: () => void openAttachment(att, resolvedUri, siblingImages),
        });
        flashNotice(msg);
      } finally {
        if (activeDownloadRef.current === controller) {
          activeDownloadRef.current = null;
        }
      }
    },
    [
      activeHostId,
      allowDownloadAttach,
      downloadAttachment,
      flashNotice,
      language,
      resolveImageUri,
      resolveOriginalImageUri,
    ],
  );

  return {
    artifactPreview,
    setArtifactPreview,
    resolveImageUri,
    openAttachment,
  };
}
