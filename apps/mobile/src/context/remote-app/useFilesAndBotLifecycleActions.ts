import type React from 'react';
import { useCallback, useMemo } from 'react';
import * as FileSystem from 'expo-file-system';
import type { EntityAvatarConfig } from '@tidehand/avatar-kit';
import {
  ATTACHMENT_PREVIEW_CAPABILITY,
  RemoteProtocolError,
  VIDEO_PREVIEW_CAPABILITY,
  type RemoteRpcClient,
} from '@tidehand/remote-protocol';
import type { createBotChatController, MobileBotSummary } from '../../features/bots/botChatStore';
import {
  applyRemoteTurnChangeAction,
  downloadArtifactChunked,
  downloadAttachmentChunked,
  downloadWorkspaceFileChunked,
  fetchAttachmentPreview,
  getRemoteTurnChangeDetail,
  listRemoteRunArtifacts,
  listRemoteTurnChanges,
  listRemoteWorkspaceFiles,
  previewRemoteWorkspaceFile,
  readRemoteWorkspaceFile,
  readRemoteWorkspaceImage,
  resolveRemoteProjectFile,
  resolveRemoteWorkspaceFile,
  type MobileWorkspaceFileEntry,
} from '../../features/files/diffAndFilesStore';
import type { MobileGroupChat } from '../../features/groups/groupChatStore';
import { seedMobileAvatarCache } from '../../features/media/avatarCache';
import { isVideoMedia } from '../../features/media/binaryUtils';
import { getHostArtifactsDir } from '../../features/media/hostMediaCache';
import {
  inferImageMimeFromName,
  isIosUnsupportedVideoFormat,
  readExistingCachedFileInfo,
  writeBytesToLocalFile,
} from '../../features/media/nativeFileIo';
import { uploadAttachmentChunked } from '../../features/media/transferClient';
import { useHostSessionStore } from '../../stores/remoteStores';
import type { PairedHostCredential } from '../../transport/secureStore';
import type { UploadedMobileAttachment } from './types';

export interface FilesAndBotLifecycleActionDeps {
  getActiveRpc: () => RemoteRpcClient | null;
  activeHostRef: React.MutableRefObject<PairedHostCredential | null>;
  chatCtrlRef: React.MutableRefObject<ReturnType<typeof createBotChatController> | null>;
  setBots: React.Dispatch<React.SetStateAction<MobileBotSummary[]>>;
  setGroupChats: React.Dispatch<React.SetStateAction<MobileGroupChat[]>>;
}

export function useFilesAndBotLifecycleActions(deps: FilesAndBotLifecycleActionDeps) {
  const { getActiveRpc, activeHostRef, chatCtrlRef, setBots, setGroupChats } = deps;

  const uploadAttachment = useCallback(
    async (
      owner: { kind: 'bot' | 'flow'; id: string },
      file: { name: string; mimeType: string; bytes: Uint8Array },
      options?: {
        signal?: AbortSignal;
        onProgress?: (progress: {
          sentChunks: number;
          totalChunks: number;
          percent: number;
          transferId: string;
        }) => void;
      },
    ): Promise<UploadedMobileAttachment> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      const connState = useHostSessionStore.getState().connectionState;
      const transport = connState.kind === 'online' ? connState.route : undefined;
      const result = await uploadAttachmentChunked(rpc, {
        owner,
        name: file.name,
        mimeType: file.mimeType,
        bytes: file.bytes,
        transport,
        signal: options?.signal,
        onProgress: options?.onProgress,
        getClient: getActiveRpc,
      });
      return {
        id: result.id,
        name: result.name,
        mimeType: result.mimeType,
        bytes: result.bytes,
        kind: result.kind,
      };
    },
    [getActiveRpc],
  );

  const listWorkspaceFiles = useCallback(
    async (botId: string, query?: string): Promise<MobileWorkspaceFileEntry[]> => {
      const rpc = getActiveRpc();
      if (!rpc) return [];
      const res = await listRemoteWorkspaceFiles(rpc, botId, query);
      return res.items;
    },
    [getActiveRpc],
  );

  const readWorkspaceFile = useCallback(
    async (botId: string, relativePath: string) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      return readRemoteWorkspaceFile(rpc, botId, relativePath);
    },
    [getActiveRpc],
  );

  const readWorkspaceImage = useCallback(
    async (botId: string, relativePath: string) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      return readRemoteWorkspaceImage(rpc, botId, relativePath);
    },
    [getActiveRpc],
  );

  const resolveWorkspaceFile = useCallback(
    async (params: { botId: string; query: string; sessionId?: string }) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      return resolveRemoteWorkspaceFile(rpc, params);
    },
    [getActiveRpc],
  );

  const previewWorkspaceFile = useCallback(
    async (params: {
      botId: string;
      relativePath?: string;
      fileToken?: string;
      sessionId?: string;
      sheet?: string;
      chapter?: number;
    }) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      return previewRemoteWorkspaceFile(rpc, params);
    },
    [getActiveRpc],
  );

  const resolveProjectFile = useCallback(
    async (params: { projectId: string; query: string; sessionId?: string }) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      return resolveRemoteProjectFile(rpc, params);
    },
    [getActiveRpc],
  );

  const downloadWorkspaceFile = useCallback(
    async (params: {
      botId: string;
      relativePath?: string;
      fileToken?: string;
      sessionId?: string;
      nameHint?: string;
      mimeHint?: string;
      mtimeMs?: number;
      variant?: 'original' | 'playable_mp4';
      cacheOnly?: boolean;
      signal?: AbortSignal;
      onDetailedProgress?: (details: {
        percent: number;
        receivedChunks: number;
        totalChunks: number;
        downloadedBytes: number;
        totalBytes: number;
      }) => void;
    }) => {
      const dir = getHostArtifactsDir(activeHostRef.current?.hostId);
      const safeBot = params.botId.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 24);
      const keyRaw = params.fileToken || params.relativePath || params.nameHint || 'file';
      let hash = 2166136261;
      for (let i = 0; i < keyRaw.length; i += 1) {
        hash ^= keyRaw.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
      }
      const keyHash = (hash >>> 0).toString(16);
      const stamp = typeof params.mtimeMs === 'number' && params.mtimeMs > 0 ? String(Math.round(params.mtimeMs)) : '0';
      const safeHint = (params.nameHint || 'file').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64) || 'file';
      const wantsMp4 = params.variant === 'playable_mp4';

      if (dir) {
        if (wantsMp4) {
          const mp4Candidate = `${dir}wsprev-mp4-${safeBot}-${keyHash}-${stamp}.mp4`;
          const mp4Hit = await readExistingCachedFileInfo(mp4Candidate);
          if (mp4Hit) {
            return {
              name: `${safeHint.replace(/\.[^.]+$/, '')}.mp4`,
              mimeType: 'video/mp4',
              localUri: mp4Hit.uri,
              transcoded: true,
              cached: true,
            };
          }
        }
        const origCandidate = `${dir}wsprev-${safeBot}-${keyHash}-${stamp}-${safeHint}`;
        const origHit = await readExistingCachedFileInfo(origCandidate);
        if (origHit && !(wantsMp4 && isIosUnsupportedVideoFormat(params.nameHint, params.mimeHint))) {
          return {
            name: params.nameHint || safeHint,
            mimeType: params.mimeHint || 'application/octet-stream',
            localUri: origHit.uri,
            transcoded: false,
            cached: true,
          };
        }
      }

      if (params.cacheOnly) {
        return {
          name: params.nameHint || safeHint,
          mimeType: params.mimeHint || 'application/octet-stream',
          localUri: '',
          cached: false,
        };
      }

      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      const connState = useHostSessionStore.getState().connectionState;
      const transport = connState.kind === 'online' ? connState.route : undefined;
      const effectiveVariant =
        wantsMp4 && rpc.hasNegotiatedCapability?.(VIDEO_PREVIEW_CAPABILITY) ? 'playable_mp4' : undefined;

      const res = await downloadWorkspaceFileChunked(rpc, {
        botId: params.botId,
        relativePath: params.relativePath,
        fileToken: params.fileToken,
        sessionId: params.sessionId,
        variant: effectiveVariant,
        transport,
        signal: params.signal,
        onInit: params.onDetailedProgress
          ? (info) =>
              params.onDetailedProgress?.({
                percent: 0,
                receivedChunks: 0,
                totalChunks: info.totalChunks,
                downloadedBytes: 0,
                totalBytes: info.totalBytes,
              })
          : undefined,
        onProgress: params.onDetailedProgress
          ? (_pct, _r, _t, details) => {
              if (details) params.onDetailedProgress?.(details);
            }
          : undefined,
      });

      if (!dir) {
        throw new RemoteProtocolError('CACHE_DIR_UNAVAILABLE');
      }
      await FileSystem.makeDirectoryAsync(dir, { intermediates: true }).catch(() => {});
      const safeName = res.name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64) || 'file';
      const targetUri = res.transcoded
        ? `${dir}wsprev-mp4-${safeBot}-${keyHash}-${stamp}.mp4`
        : `${dir}wsprev-${safeBot}-${keyHash}-${stamp}-${safeName}`;
      await writeBytesToLocalFile(targetUri, res.bytes);

      // Best-effort 256 MiB LRU eviction across `wsprev-*` cache entries for this host.
      void FileSystem.readDirectoryAsync(dir)
        .then(async (names) => {
          const previewNames = names.filter((n) => n.startsWith('wsprev-'));
          if (previewNames.length <= 4) return;
          const entries: Array<{ uri: string; size: number; mtime: number }> = [];
          let totalBytes = 0;
          for (const n of previewNames) {
            const uri = `${dir}${n}`;
            const info = await FileSystem.getInfoAsync(uri).catch(() => null);
            if (!info || !info.exists || info.isDirectory) continue;
            const size = typeof info.size === 'number' ? info.size : 0;
            const mtime = typeof info.modificationTime === 'number' ? info.modificationTime : 0;
            entries.push({ uri, size, mtime });
            totalBytes += size;
          }
          const MAX_WS_PREVIEW_CACHE_BYTES = 256 * 1024 * 1024;
          if (totalBytes <= MAX_WS_PREVIEW_CACHE_BYTES) return;
          entries.sort((a, b) => a.mtime - b.mtime);
          for (const item of entries) {
            if (totalBytes <= MAX_WS_PREVIEW_CACHE_BYTES) break;
            if (item.uri === targetUri) continue;
            await FileSystem.deleteAsync(item.uri, { idempotent: true }).catch(() => {});
            totalBytes -= item.size;
          }
        })
        .catch(() => {});

      return {
        name: res.name,
        mimeType: res.mimeType,
        localUri: targetUri,
        originalBytes: res.originalBytes,
        transcoded: res.transcoded,
        cached: false,
      };
    },
    [activeHostRef, getActiveRpc],
  );

  const listTurnChanges = useCallback(
    async (params: { botId: string; sessionId: string } | { flowId: string; runId?: string }) => {
      const rpc = getActiveRpc();
      if (!rpc) return [];
      return listRemoteTurnChanges(rpc, params);
    },
    [getActiveRpc],
  );

  const getTurnChangeDetail = useCallback(
    async (params: ({ botId: string; sessionId: string } | { flowId: string }) & { changeSetId: string }) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      return getRemoteTurnChangeDetail(rpc, params);
    },
    [getActiveRpc],
  );

  const applyTurnChangeAction = useCallback(
    async (
      params: ({ botId: string; sessionId: string } | { flowId: string }) & {
        changeSetId: string;
        action: 'undo' | 'reapply';
        confirmedHighRisk: boolean;
      },
    ) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      return applyRemoteTurnChangeAction(rpc, params);
    },
    [getActiveRpc],
  );

  const listRunArtifacts = useCallback(
    async (runId: string) => {
      const rpc = getActiveRpc();
      if (!rpc) return [];
      return listRemoteRunArtifacts(rpc, runId);
    },
    [getActiveRpc],
  );

  const downloadArtifact = useCallback(
    async (
      runId: string,
      artifactId: string,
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
    ) => {
      const dir = getHostArtifactsDir(activeHostRef.current?.hostId);
      const safeRun = runId.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 48);
      const safeArt = artifactId.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64);

      if (dir && (options?.preferCachedFile || options?.variant === 'playable_mp4')) {
        if (options?.variant === 'playable_mp4') {
          const mp4Candidate = `${dir}art-vid-mp4-${safeRun}-${safeArt}.mp4`;
          const hit = await readExistingCachedFileInfo(mp4Candidate);
          if (hit) {
            const stem = (options.nameHint || 'video').replace(/\.[^.]+$/, '');
            return {
              name: `${stem}.mp4`,
              mimeType: 'video/mp4',
              bytes: new Uint8Array(0),
              sha256: '',
              localUri: hit.uri,
              transcoded: true,
              cached: true,
            };
          }
        }
        if (options?.nameHint) {
          const safeHint = options.nameHint.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'artifact';
          const origCandidate = `${dir}art-${safeRun}-${safeArt}-${safeHint}`;
          const hit = await readExistingCachedFileInfo(origCandidate);
          if (
            hit &&
            !(options?.variant === 'playable_mp4' && isIosUnsupportedVideoFormat(options.nameHint, options.mimeHint))
          ) {
            return {
              name: options.nameHint,
              mimeType: options.mimeHint || 'application/octet-stream',
              bytes: new Uint8Array(0),
              sha256: '',
              localUri: hit.uri,
              transcoded: false,
              cached: true,
            };
          }
        }
      }

      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      const connState = useHostSessionStore.getState().connectionState;
      const transport = connState.kind === 'online' ? connState.route : undefined;
      const effectiveVariant =
        options?.variant === 'playable_mp4' && rpc.hasNegotiatedCapability?.(VIDEO_PREVIEW_CAPABILITY)
          ? 'playable_mp4'
          : undefined;
      const res = await downloadArtifactChunked(rpc, {
        runId,
        artifactId,
        variant: effectiveVariant,
        transport,
        signal: options?.signal,
        onInit: options?.onDetailedProgress
          ? (info) => {
              options.onDetailedProgress?.({
                percent: 0,
                receivedChunks: 0,
                totalChunks: info.totalChunks,
                downloadedBytes: 0,
                totalBytes: info.totalBytes,
              });
            }
          : undefined,
        onProgress:
          onProgress || options?.onDetailedProgress
            ? (pct, _r, _t, details) => {
                onProgress?.(pct);
                if (details) options?.onDetailedProgress?.(details);
              }
            : undefined,
      });
      let localUri: string | undefined;
      if (dir) {
        await FileSystem.makeDirectoryAsync(dir, { intermediates: true }).catch(() => {});
        const safeName = res.name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'artifact';
        const targetUri = res.transcoded
          ? `${dir}art-vid-mp4-${safeRun}-${safeArt}.mp4`
          : `${dir}art-${safeRun}-${safeArt}-${safeName}`;
        const wrote = await writeBytesToLocalFile(targetUri, res.bytes).catch(() => false);
        if (wrote) localUri = targetUri;
      }
      return { ...res, localUri };
    },
    [activeHostRef, getActiveRpc],
  );

  const downloadAttachment = useCallback(
    async (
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
    ) => {
      const dir = getHostArtifactsDir(activeHostRef.current?.hostId);
      const safeId = attachmentId.replace(/[^a-zA-Z0-9._-]/g, '_');

      // Check local disk cache first so re-opening downloaded videos/PDFs/images is instant.
      if (dir && (options?.preferCachedFile || options?.variant === 'playable_mp4')) {
        if (options?.variant === 'playable_mp4') {
          const mp4Candidate = `${dir}att-vid-mp4-${safeId}.mp4`;
          const hit = await readExistingCachedFileInfo(mp4Candidate);
          if (hit) {
            const stem = (options.nameHint || 'video').replace(/\.[^.]+$/, '');
            return {
              name: `${stem}.mp4`,
              mimeType: 'video/mp4',
              bytes: new Uint8Array(0),
              sha256: '',
              localUri: hit.uri,
              transcoded: true,
              cached: true,
            };
          }
        }
        if (options?.nameHint) {
          const safeHint = options.nameHint.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'attachment';
          const origCandidate = `${dir}att-${safeId}-${safeHint}`;
          const hit = await readExistingCachedFileInfo(origCandidate);
          if (
            hit &&
            !(options?.variant === 'playable_mp4' && isIosUnsupportedVideoFormat(options.nameHint, options.mimeHint))
          ) {
            return {
              name: options.nameHint,
              mimeType: options.mimeHint || 'application/octet-stream',
              bytes: new Uint8Array(0),
              sha256: '',
              localUri: hit.uri,
              transcoded: false,
              cached: true,
            };
          }
        }
      }

      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      const connState = useHostSessionStore.getState().connectionState;
      const transport = connState.kind === 'online' ? connState.route : undefined;
      const effectiveVariant =
        options?.variant === 'playable_mp4' && rpc.hasNegotiatedCapability?.(VIDEO_PREVIEW_CAPABILITY)
          ? 'playable_mp4'
          : undefined;
      const res = await downloadAttachmentChunked(rpc, {
        attachmentId,
        owner,
        variant: effectiveVariant,
        transport,
        signal: options?.signal,
        onInit: options?.onDetailedProgress
          ? (info) => {
              options.onDetailedProgress?.({
                percent: 0,
                receivedChunks: 0,
                totalChunks: info.totalChunks,
                downloadedBytes: 0,
                totalBytes: info.totalBytes,
              });
            }
          : undefined,
        onProgress:
          onProgress || options?.onDetailedProgress
            ? (pct, _r, _t, details) => {
                onProgress?.(pct);
                if (details) options?.onDetailedProgress?.(details);
              }
            : undefined,
      });
      let localUri: string | undefined;
      if (dir) {
        await FileSystem.makeDirectoryAsync(dir, { intermediates: true }).catch(() => {});
        const safeName = res.name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'attachment';
        const targetUri = res.transcoded ? `${dir}att-vid-mp4-${safeId}.mp4` : `${dir}att-${safeId}-${safeName}`;
        const wrote = await writeBytesToLocalFile(targetUri, res.bytes).catch(() => false);
        if (wrote) localUri = targetUri;
      }
      return { ...res, localUri };
    },
    [activeHostRef, getActiveRpc],
  );

  const downloadAttachmentPreview = useCallback(
    async (
      attachmentId: string,
      owner?: { kind: 'bot' | 'flow'; id: string },
      options?: { maxEdge?: number; nameHint?: string },
    ) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      const dir = getHostArtifactsDir(activeHostRef.current?.hostId);
      const safeId = attachmentId.replace(/[^a-zA-Z0-9._-]/g, '_');
      const isVideoHint = Boolean(options?.nameHint && isVideoMedia(options.nameHint));
      const requestedEdge = options?.maxEdge ?? 1024;
      const tier = requestedEdge <= 512 ? 512 : requestedEdge <= 1024 ? 1024 : 1440;

      // Prefer an already-cached original image or cached video poster on disk before hitting the network.
      if (dir && isVideoHint) {
        const posterCandidate = `${dir}att-prev-${tier}-${safeId}.jpg`;
        const hit = await readExistingCachedFileInfo(posterCandidate);
        if (hit) {
          return {
            name: options!.nameHint!,
            mimeType: 'image/jpeg',
            bytes: hit.size,
            originalBytes: hit.size,
            preview: true,
            fullAvailable: true,
            localUri: hit.uri,
          };
        }
      } else if (dir && options?.nameHint) {
        const safeHint = options.nameHint.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'attachment';
        const originalCandidate = `${dir}att-${safeId}-${safeHint}`;
        const info = await FileSystem.getInfoAsync(originalCandidate).catch(() => null);
        if (info?.exists && !info.isDirectory) {
          const size = 'size' in info && typeof info.size === 'number' ? info.size : 0;
          return {
            name: options.nameHint,
            mimeType: inferImageMimeFromName(options.nameHint),
            bytes: size,
            originalBytes: size,
            preview: false,
            fullAvailable: true,
            localUri: originalCandidate,
          };
        }
      }

      if (rpc.hasNegotiatedCapability?.(ATTACHMENT_PREVIEW_CAPABILITY)) {
        try {
          const res = await fetchAttachmentPreview(rpc, {
            kind: 'attachment',
            attachmentId,
            owner,
            maxEdge: tier,
          });
          if (res?.base64) {
            let localUri: string | undefined;
            if (dir) {
              await FileSystem.makeDirectoryAsync(dir, { intermediates: true }).catch(() => {});
              const safeName = (res.name || options?.nameHint || 'attachment')
                .replace(/[^a-zA-Z0-9._-]/g, '_')
                .slice(0, 80);
              const ext = res.mimeType === 'image/png' ? 'png' : 'jpg';
              const targetUri = res.preview
                ? `${dir}att-prev-${tier}-${safeId}.${ext}`
                : `${dir}att-${safeId}-${safeName || 'attachment'}`;
              await FileSystem.writeAsStringAsync(targetUri, res.base64, {
                encoding: FileSystem.EncodingType.Base64,
              }).catch(() => {});
              localUri = targetUri;
            }
            return {
              name: res.name,
              mimeType: res.mimeType,
              bytes: res.bytes,
              originalBytes: res.originalBytes,
              preview: res.preview,
              fullAvailable: res.fullAvailable,
              localUri,
            };
          }
        } catch {
          // Fall back seamlessly below.
        }
      }

      // Never download a full raw video when only requesting a poster thumbnail.
      if (isVideoHint) {
        return {
          name: options?.nameHint || 'video',
          mimeType: 'video/mp4',
          bytes: 0,
          originalBytes: 0,
          preview: false,
          fullAvailable: true,
          localUri: undefined,
        };
      }

      const full = await downloadAttachment(attachmentId, owner);
      return {
        name: full.name,
        mimeType: full.mimeType,
        bytes: full.bytes.byteLength,
        originalBytes: full.bytes.byteLength,
        preview: false,
        fullAvailable: true,
        localUri: full.localUri,
      };
    },
    [activeHostRef, downloadAttachment, getActiveRpc],
  );

  const downloadArtifactPreview = useCallback(
    async (runId: string, artifactId: string, options?: { maxEdge?: number }) => {
      const rpc = getActiveRpc();
      if (!rpc || !rpc.hasNegotiatedCapability?.(ATTACHMENT_PREVIEW_CAPABILITY)) return null;
      const dir = getHostArtifactsDir(activeHostRef.current?.hostId);
      const requestedEdge = options?.maxEdge ?? 1024;
      const tier = requestedEdge <= 512 ? 512 : requestedEdge <= 1024 ? 1024 : 1440;
      try {
        const res = await fetchAttachmentPreview(rpc, {
          kind: 'artifact',
          runId,
          artifactId,
          maxEdge: tier,
        });
        if (!res?.base64) return null;
        let localUri: string | undefined;
        if (dir) {
          await FileSystem.makeDirectoryAsync(dir, { intermediates: true }).catch(() => {});
          const safeId = artifactId.replace(/[^a-zA-Z0-9._-]/g, '_');
          const ext = res.mimeType === 'image/png' ? 'png' : 'jpg';
          const targetUri = `${dir}art-prev-${tier}-${safeId}.${ext}`;
          await FileSystem.writeAsStringAsync(targetUri, res.base64, {
            encoding: FileSystem.EncodingType.Base64,
          }).catch(() => {});
          localUri = targetUri;
        }
        return {
          name: res.name,
          mimeType: res.mimeType,
          bytes: res.bytes,
          originalBytes: res.originalBytes,
          preview: res.preview,
          fullAvailable: res.fullAvailable,
          localUri,
        };
      } catch {
        return null;
      }
    },
    [activeHostRef, getActiveRpc],
  );

  const uploadAvatar = useCallback(
    async (dataBase64: string, mimeType?: string): Promise<{ assetId: string; mimeType: string; bytes: number }> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      const uploaded = await rpc.invoke<{ assetId: string; mimeType: string; bytes: number }>('avatars.upload', {
        dataBase64,
        ...(mimeType ? { mimeType } : {}),
      });
      await seedMobileAvatarCache(uploaded.assetId, uploaded.mimeType, dataBase64).catch(() => undefined);
      return uploaded;
    },
    [getActiveRpc],
  );

  const createBot = useCallback(
    async (input: {
      name: string;
      role: string;
      summary?: string;
      avatarColor?: string;
      avatar?: EntityAvatarConfig;
      starterPrompts?: string[];
      selection?: Record<string, unknown>;
      groupId?: string;
      allowWebSearch?: boolean;
      allowShell?: boolean;
      allowExtendedContextWindow?: boolean;
      permissionPolicy?: 'ask' | 'workspace_auto' | 'trusted';
      confirmedHighRisk?: boolean;
    }): Promise<MobileBotSummary | undefined> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      const created = await rpc.invoke<MobileBotSummary>('remote.botCreate', input);
      const updated = await chatCtrlRef.current?.listBots().catch(() => null);
      if (updated) setBots(updated);
      return created;
    },
    [chatCtrlRef, getActiveRpc, setBots],
  );

  const updateBot = useCallback(
    async (
      botId: string,
      expectedVersion: number | undefined,
      patch: {
        name?: string;
        role?: string;
        summary?: string;
        avatarColor?: string;
        avatar?: EntityAvatarConfig;
        starterPrompts?: string[];
        selection?: Record<string, unknown>;
        groupId?: string | null;
        allowWebSearch?: boolean;
        allowShell?: boolean;
        allowExtendedContextWindow?: boolean;
        permissionPolicy?: 'ask' | 'workspace_auto' | 'trusted';
        confirmedHighRisk?: boolean;
      },
    ): Promise<MobileBotSummary | undefined> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      const updated = await rpc.invoke<MobileBotSummary>('remote.botUpdate', {
        botId,
        ...(typeof expectedVersion === 'number' ? { expectedVersion } : {}),
        ...patch,
      });
      const list = await chatCtrlRef.current?.listBots().catch(() => null);
      if (list) setBots(list);
      return updated;
    },
    [chatCtrlRef, getActiveRpc, setBots],
  );

  const archiveBot = useCallback(
    async (botId: string, expectedVersion: number) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      await rpc.invoke('remote.botArchive', { botId, expectedVersion });
      const list = await chatCtrlRef.current?.listBots().catch(() => null);
      if (list) setBots(list);
    },
    [chatCtrlRef, getActiveRpc, setBots],
  );

  const restoreBot = useCallback(
    async (botId: string, expectedVersion: number) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      await rpc.invoke('remote.botRestore', { botId, expectedVersion });
      const list = await chatCtrlRef.current?.listBots().catch(() => null);
      if (list) setBots(list);
    },
    [chatCtrlRef, getActiveRpc, setBots],
  );

  const deleteBot = useCallback(
    async (botId: string, expectedVersion: number, deleteDefaultWorkspace = false) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      await rpc.invoke('remote.botDelete', { botId, expectedVersion, deleteDefaultWorkspace });
      const list = await chatCtrlRef.current?.listBots().catch(() => null);
      if (list) setBots(list);
      const gcRows = await rpc.invoke<MobileGroupChat[]>('groupChats.list', {}).catch(() => null);
      if (Array.isArray(gcRows)) setGroupChats(gcRows);
    },
    [chatCtrlRef, getActiveRpc, setBots, setGroupChats],
  );

  const listArchivedBots = useCallback(async (): Promise<MobileBotSummary[]> => {
    const rpc = getActiveRpc();
    if (!rpc) return [];
    const rows = await rpc.invoke<MobileBotSummary[]>('bots.list', { includeArchived: true }).catch(() => []);
    return Array.isArray(rows) ? rows.filter((b) => b.archived) : [];
  }, [getActiveRpc]);

  const listArchivedGroupChats = useCallback(async (): Promise<MobileGroupChat[]> => {
    const rpc = getActiveRpc();
    if (!rpc) return [];
    const rows = await rpc.invoke<MobileGroupChat[]>('groupChats.list', { includeArchived: true }).catch(() => []);
    return Array.isArray(rows) ? rows.filter((g) => g.archived) : [];
  }, [getActiveRpc]);

  const deleteGroupChat = useCallback(
    async (groupChatId: string, expectedVersion: number) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      await rpc.invoke('groupChats.delete', { groupChatId, expectedVersion });
      const rows = await rpc.invoke<MobileGroupChat[]>('groupChats.list', {}).catch(() => null);
      if (Array.isArray(rows)) setGroupChats(rows);
    },
    [getActiveRpc, setGroupChats],
  );

  return useMemo(
    () => ({
      uploadAttachment,
      listWorkspaceFiles,
      readWorkspaceFile,
      readWorkspaceImage,
      resolveWorkspaceFile,
      previewWorkspaceFile,
      downloadWorkspaceFile,
      resolveProjectFile,
      listTurnChanges,
      getTurnChangeDetail,
      applyTurnChangeAction,
      listRunArtifacts,
      downloadArtifact,
      downloadAttachment,
      downloadAttachmentPreview,
      downloadArtifactPreview,
      uploadAvatar,
      createBot,
      updateBot,
      archiveBot,
      restoreBot,
      deleteBot,
      listArchivedBots,
      listArchivedGroupChats,
      deleteGroupChat,
    }),
    [
      uploadAttachment,
      listWorkspaceFiles,
      readWorkspaceFile,
      readWorkspaceImage,
      resolveWorkspaceFile,
      previewWorkspaceFile,
      downloadWorkspaceFile,
      resolveProjectFile,
      listTurnChanges,
      getTurnChangeDetail,
      applyTurnChangeAction,
      listRunArtifacts,
      downloadArtifact,
      downloadAttachment,
      downloadAttachmentPreview,
      downloadArtifactPreview,
      uploadAvatar,
      createBot,
      updateBot,
      archiveBot,
      restoreBot,
      deleteBot,
      listArchivedBots,
      listArchivedGroupChats,
      deleteGroupChat,
    ],
  );
}
