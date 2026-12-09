import type React from 'react';
import { useCallback, useMemo } from 'react';
import * as FileSystem from 'expo-file-system';
import type { EntityAvatarConfig } from '@tidehand/avatar-kit';
import { RemoteProtocolError, type RemoteRpcClient } from '@tidehand/remote-protocol';
import type { createBotChatController, MobileBotSummary } from '../../features/bots/botChatStore';
import {
  applyRemoteTurnChangeAction,
  downloadArtifactChunked,
  downloadAttachmentChunked,
  getRemoteTurnChangeDetail,
  listRemoteRunArtifacts,
  listRemoteTurnChanges,
  listRemoteWorkspaceFiles,
  readRemoteWorkspaceFile,
  readRemoteWorkspaceImage,
  type MobileWorkspaceFileEntry,
} from '../../features/files/diffAndFilesStore';
import type { MobileGroupChat } from '../../features/groups/groupChatStore';
import { seedMobileAvatarCache } from '../../features/media/avatarCache';
import { uint8ArrayToBase64 } from '../../features/media/binaryUtils';
import { getHostArtifactsDir } from '../../features/media/hostMediaCache';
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
    async (runId: string, artifactId: string, onProgress?: (percent: number) => void) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      const connState = useHostSessionStore.getState().connectionState;
      const transport = connState.kind === 'online' ? connState.route : undefined;
      return downloadArtifactChunked(rpc, {
        runId,
        artifactId,
        transport,
        onProgress: onProgress ? (pct) => onProgress(pct) : undefined,
      });
    },
    [getActiveRpc],
  );

  const downloadAttachment = useCallback(
    async (
      attachmentId: string,
      owner?: { kind: 'bot' | 'flow'; id: string },
      onProgress?: (percent: number) => void,
    ) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      const connState = useHostSessionStore.getState().connectionState;
      const transport = connState.kind === 'online' ? connState.route : undefined;
      const res = await downloadAttachmentChunked(rpc, {
        attachmentId,
        owner,
        transport,
        onProgress: onProgress ? (pct) => onProgress(pct) : undefined,
      });
      let localUri: string | undefined;
      const dir = getHostArtifactsDir(activeHostRef.current?.hostId);
      if (dir) {
        await FileSystem.makeDirectoryAsync(dir, { intermediates: true }).catch(() => {});
        const safeName = res.name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'attachment';
        const targetUri = `${dir}att-${attachmentId.replace(/[^a-zA-Z0-9._-]/g, '_')}-${safeName}`;
        await FileSystem.writeAsStringAsync(targetUri, uint8ArrayToBase64(res.bytes), {
          encoding: FileSystem.EncodingType.Base64,
        }).catch(() => {});
        localUri = targetUri;
      }
      return { ...res, localUri };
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
      listTurnChanges,
      getTurnChangeDetail,
      applyTurnChangeAction,
      listRunArtifacts,
      downloadArtifact,
      downloadAttachment,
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
      listTurnChanges,
      getTurnChangeDetail,
      applyTurnChangeAction,
      listRunArtifacts,
      downloadArtifact,
      downloadAttachment,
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
