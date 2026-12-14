import { useCallback, useState } from 'react';
import * as FileSystem from 'expo-file-system';
import type { MobileArtifactPreviewPayload } from '../../components/ArtifactPreviewModal';
import { cacheAttachmentThumbnailUri, getCachedAttachmentThumbnailUri } from '../../components/ChatAttachmentGallery';
import type { MobileGalleryImageItem } from '../../components/rich-content/MobileImageLightbox';
import type { MobileLanguage } from '../../i18n';
import { tMobile } from '../../i18n';
import type { MobileChatAttachment } from '../bots/botChatStore';
import { classifyArtifactPreviewKind, uint8ArrayToBase64 } from '../media/binaryUtils';
import { getHostArtifactsDir } from '../media/hostMediaCache';
import { formatRemoteErrorMessage } from '../security/aclPermissions';

type DownloadAttachmentFn = (
  attachmentId: string,
  owner?: { kind: 'bot' | 'flow'; id: string },
) => Promise<{ name: string; mimeType: string; bytes: Uint8Array; sha256: string; localUri?: string }>;

/**
 * Resolves thumbnail URIs and opens full-screen previews for attachments inside group chat transcripts.
 */
export function useGroupAttachmentPreview(params: {
  activeHostId: string | undefined;
  allowDownloadAttach: boolean;
  language: MobileLanguage;
  downloadAttachment: DownloadAttachmentFn;
  flashNotice: (text: string) => void;
}) {
  const { activeHostId, allowDownloadAttach, language, downloadAttachment, flashNotice } = params;
  const [artifactPreview, setArtifactPreview] = useState<MobileArtifactPreviewPayload | null>(null);

  const resolveImageUri = useCallback(
    async (att: MobileChatAttachment): Promise<string | undefined> => {
      if (att.localUri) return att.localUri;
      const cached = getCachedAttachmentThumbnailUri(att.id, activeHostId);
      if (cached) return cached;
      if (!allowDownloadAttach) return undefined;
      try {
        const owner = att.owner ?? (att.botId ? { kind: 'bot' as const, id: att.botId } : undefined);
        const downloaded = await downloadAttachment(att.id, owner);
        if (downloaded.localUri) {
          cacheAttachmentThumbnailUri(att.id, downloaded.localUri, activeHostId);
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
        cacheAttachmentThumbnailUri(att.id, target, activeHostId);
        return target;
      } catch {
        return undefined;
      }
    },
    [activeHostId, allowDownloadAttach, downloadAttachment],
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
          const knownUri = isCurrent
            ? activeUri
            : (item.localUri ?? getCachedAttachmentThumbnailUri(item.id, activeHostId));
          return {
            id: item.id,
            name: item.name,
            mimeType: item.mimeType || 'image/jpeg',
            uri: knownUri,
            caption: item.caption,
            width: item.width,
            height: item.height,
            ...(isCurrent && svgText ? { svgText } : {}),
            resolveUri: knownUri ? undefined : () => resolveImageUri(item),
          };
        });
        const idx = siblingImages.findIndex((item) => item.id === activeAttachment.id);
        return { gallery, initialIndex: idx >= 0 ? idx : 0 };
      };

      const mimeType = att.mimeType || 'application/octet-stream';
      const kind = classifyArtifactPreviewKind(att.name, mimeType);
      const isSvg = mimeType.toLowerCase() === 'image/svg+xml' || /\.svg$/i.test(att.name ?? '');
      if (resolvedUri && kind === 'image') {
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
          ...galleryMeta,
        });
        return;
      }
      if (!allowDownloadAttach) {
        flashNotice(tMobile(language, 'mobile.bots.upgradeMacHostOrEnable'));
        return;
      }
      try {
        const owner = att.owner ?? (att.botId ? { kind: 'bot' as const, id: att.botId } : undefined);
        const downloaded = await downloadAttachment(att.id, owner);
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
        const text = shouldDecodeText ? new TextDecoder('utf-8', { fatal: false }).decode(downloaded.bytes) : undefined;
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
          ...galleryMeta,
        });
      } catch (err) {
        flashNotice(formatRemoteErrorMessage(err, language));
      }
    },
    [activeHostId, allowDownloadAttach, downloadAttachment, flashNotice, language, resolveImageUri],
  );

  return {
    artifactPreview,
    setArtifactPreview,
    resolveImageUri,
    openAttachment,
  };
}
