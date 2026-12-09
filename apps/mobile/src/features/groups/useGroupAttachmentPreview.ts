import { useCallback, useState } from 'react';
import * as FileSystem from 'expo-file-system';
import type { MobileArtifactPreviewPayload } from '../../components/ArtifactPreviewModal';
import { cacheAttachmentThumbnailUri, getCachedAttachmentThumbnailUri } from '../../components/ChatAttachmentGallery';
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
    async (att: MobileChatAttachment, resolvedUri?: string) => {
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
        setArtifactPreview({ name: att.name, mimeType, kind, text: svgText, localUri: resolvedUri });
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
            await FileSystem.makeDirectoryAsync(dir, { intermediates: true }).catch(() => {});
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
        setArtifactPreview({
          name: downloaded.name || att.name,
          mimeType: resolvedMime,
          kind: resolvedKind,
          text,
          localUri,
        });
      } catch (err) {
        flashNotice(formatRemoteErrorMessage(err, language));
      }
    },
    [activeHostId, allowDownloadAttach, downloadAttachment, flashNotice, language],
  );

  return {
    artifactPreview,
    setArtifactPreview,
    resolveImageUri,
    openAttachment,
  };
}
