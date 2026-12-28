import type React from 'react';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import * as FileSystem from 'expo-file-system';
import { RemoteProtocolError, type EffectiveAclView, type MessageTriggerMeta } from '@tidehand/remote-protocol';
import type { MobileArtifactPreviewPayload } from '../../components/ArtifactPreviewModal';
import type { MobileGalleryImageItem } from '../../components/rich-content/MobileImageLightbox';
import type { MobileResolvedLocalImage } from '../../components/rich-content/MobileMarkdownImage';
import {
  cacheAttachmentThumbnailUri,
  getCachedAttachmentEntry,
  getCachedAttachmentThumbnailUri,
  isImageAttachment,
} from '../../components/ChatAttachmentGallery';
import type { RemoteAppActionsValue } from '../../context/RemoteAppContext';
import type { MobileLanguage } from '../../i18n';
import { classifyArtifactPreviewKind, isVideoMedia } from '../media/binaryUtils';
import { getHostArtifactsDir } from '../media/hostMediaCache';
import { canBrowseWorkspaceTreeOnHost, formatRemoteErrorMessage } from '../security/aclPermissions';
import type { MobileChatAttachment, MobileChatMessage, MobileConversationItem } from './botChatStore';
import type { MobileControlActionRecord, MobileRunInspectDetail } from './controlAndInsightsStore';
import { useFlowStore } from '../../stores/remoteStores';
import { useMobileBotChatLocalFilePreview } from '../files/useMobileLocalFilePreview';
import type { MobileScheduleSummary } from '../flows/flowStore';
import type {
  MobileArtifactRecord,
  MobileTurnChangeSetDetail,
  MobileTurnChangeSetSummary,
} from '../files/diffAndFilesStore';

export function useBotChatResourceActions(params: {
  botId: string;
  resolvedSessionId: string | undefined;
  activeHostId: string | undefined;
  language: MobileLanguage;
  effectiveAcl: EffectiveAclView | null;
  hostCapabilities: ReadonlySet<string>;
  allowDownloadAttach: boolean;
  canUndoDiff: boolean;
  messages: readonly MobileChatMessage[];
  isStreaming: boolean;
  turnChanges: readonly MobileTurnChangeSetSummary[];
  controlActions: readonly MobileControlActionRecord[];
  requestedArtifactRunIdsRef: { current: Set<string> };
  flashNotice: (msg: string) => void;
  setTurnChanges: React.Dispatch<React.SetStateAction<MobileTurnChangeSetSummary[]>>;
  setControlActions: React.Dispatch<React.SetStateAction<MobileControlActionRecord[]>>;
  setArtifactsByRun: React.Dispatch<React.SetStateAction<Record<string, MobileArtifactRecord[]>>>;
  setArtifactPreview: (v: MobileArtifactPreviewPayload | null) => void;
  setArtifactDownloadProgress: (v: { artifactId: string; percent: number } | null) => void;
  setShowInspector: (v: boolean) => void;
  openInspectorSection: (section: string) => void;
  navigateToRoute: (route: string) => void;
  setArchivedConversations: (v: MobileConversationItem[]) => void;
  setShowRunDetail: (v: boolean) => void;
  setLoadingRunDetail: (v: boolean) => void;
  setRunDetail: (v: MobileRunInspectDetail | null) => void;
  setShowDiffModal: (v: boolean) => void;
  setLoadingDiff: (v: boolean) => void;
  setDiffDetail: (v: MobileTurnChangeSetDetail | null) => void;
  listWorkspaceFiles: RemoteAppActionsValue['listWorkspaceFiles'];
  listWorkspaceTree: RemoteAppActionsValue['listWorkspaceTree'];
  readWorkspaceFile: RemoteAppActionsValue['readWorkspaceFile'];
  readWorkspaceImage: RemoteAppActionsValue['readWorkspaceImage'];
  downloadAttachment: RemoteAppActionsValue['downloadAttachment'];
  downloadAttachmentPreview?: RemoteAppActionsValue['downloadAttachmentPreview'];
  listTurnChanges: RemoteAppActionsValue['listTurnChanges'];
  listControlActions: RemoteAppActionsValue['listControlActions'];
  undoControlAction: RemoteAppActionsValue['undoControlAction'];
  listArchivedConversations: RemoteAppActionsValue['listArchivedConversations'];
  inspectRunDetail: RemoteAppActionsValue['inspectRunDetail'];
  getTurnChangeDetail: RemoteAppActionsValue['getTurnChangeDetail'];
  applyTurnChangeAction: RemoteAppActionsValue['applyTurnChangeAction'];
  listRunArtifacts: RemoteAppActionsValue['listRunArtifacts'];
  downloadArtifact: RemoteAppActionsValue['downloadArtifact'];
  setShowWorkspaceFiles?: (v: boolean) => void;
  parentOnOpenLocalPath?: (path: string) => Promise<boolean> | boolean;
  onOpenScheduleEditor?: (schedule: MobileScheduleSummary) => void;
}) {
  const {
    botId,
    resolvedSessionId,
    activeHostId,
    language,
    effectiveAcl,
    hostCapabilities,
    allowDownloadAttach,
    canUndoDiff,
    messages,
    isStreaming,
    turnChanges,
    controlActions,
    requestedArtifactRunIdsRef,
    flashNotice,
    setTurnChanges,
    setControlActions,
    setArtifactsByRun,
    setArtifactPreview,
    setArtifactDownloadProgress,
    setShowInspector,
    openInspectorSection,
    navigateToRoute,
    setArchivedConversations,
    setShowRunDetail,
    setLoadingRunDetail,
    setRunDetail,
    setShowDiffModal,
    setLoadingDiff,
    setDiffDetail,
    listWorkspaceFiles,
    listWorkspaceTree,
    readWorkspaceFile,
    readWorkspaceImage,
    downloadAttachment,
    downloadAttachmentPreview,
    listTurnChanges,
    listControlActions,
    undoControlAction,
    listArchivedConversations,
    inspectRunDetail,
    getTurnChangeDetail,
    applyTurnChangeAction,
    listRunArtifacts,
    downloadArtifact,
    setShowWorkspaceFiles,
    parentOnOpenLocalPath,
    onOpenScheduleEditor,
  } = params;

  const localFilePreview = useMobileBotChatLocalFilePreview({
    botId,
    sessionId: resolvedSessionId,
    language,
    hostCapabilities,
    parentOnOpenLocalPath,
    setArtifactPreview,
    onOpenDirectory: setShowWorkspaceFiles ? () => setShowWorkspaceFiles(true) : undefined,
  });

  const handleListWorkspaceFiles = useCallback(
    async (q?: string) => {
      if (!botId) return [];
      if (canBrowseWorkspaceTreeOnHost(effectiveAcl, hostCapabilities)) {
        const tree = await listWorkspaceTree(botId, q).catch(() => null);
        if (tree !== null) {
          return tree.items
            .filter((entry) => entry.kind === 'file')
            .map((entry) => ({
              path: entry.displayPath,
              displayPath: entry.displayPath,
              name: entry.name,
              size: entry.size,
              kind: 'file' as const,
            }));
        }
      }
      return listWorkspaceFiles(botId, q);
    },
    [botId, effectiveAcl, hostCapabilities, listWorkspaceFiles, listWorkspaceTree],
  );

  const handleReadWorkspaceFile = useCallback(
    (relPath: string) => readWorkspaceFile(botId ?? '', relPath),
    [botId, readWorkspaceFile],
  );

  const localImageCacheRef = useRef<Map<string, MobileResolvedLocalImage>>(new Map());

  const handleResolveLocalImage = useCallback(
    async (relPath: string): Promise<MobileResolvedLocalImage | null> => {
      if (!botId) return null;
      const cacheKey = `${activeHostId ?? 'local'}:${botId}:${relPath}`;
      const cached = localImageCacheRef.current.get(cacheKey);
      if (cached) return cached;
      try {
        const res = await readWorkspaceImage(botId, relPath);
        let uri = `data:${res.mimeType};base64,${res.base64}`;
        const dir = getHostArtifactsDir(activeHostId);
        if (dir) {
          await FileSystem.makeDirectoryAsync(dir, { intermediates: true }).catch(() => {});
          const safeHash = relPath.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-60);
          const safeName = (res.name || 'image').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 60);
          const target = `${dir}wsimg-${botId.slice(0, 12)}-${safeHash}-${safeName}`;
          await FileSystem.writeAsStringAsync(target, res.base64, {
            encoding: FileSystem.EncodingType.Base64,
          });
          uri = target;
        }
        let text: string | undefined;
        if (res.mimeType.toLowerCase() === 'image/svg+xml' && res.bytes <= 512 * 1024) {
          try {
            const binary = atob(res.base64);
            const bytes = new Uint8Array(binary.length);
            for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
            text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
          } catch {
            // Optional source view fallback.
          }
        }
        const resolved: MobileResolvedLocalImage = { uri, mimeType: res.mimeType, name: res.name, text };
        if (localImageCacheRef.current.size >= 48) {
          const oldest = localImageCacheRef.current.keys().next().value;
          if (oldest !== undefined) localImageCacheRef.current.delete(oldest);
        }
        localImageCacheRef.current.set(cacheKey, resolved);
        return resolved;
      } catch {
        return null;
      }
    },
    [activeHostId, botId, readWorkspaceImage],
  );

  const activeAttachmentDownloadRef = useRef<AbortController | null>(null);

  useEffect(
    () => () => {
      activeAttachmentDownloadRef.current?.abort();
      activeAttachmentDownloadRef.current = null;
    },
    [],
  );

  const handleResolveAttachmentImageUri = useCallback(
    async (att: MobileChatAttachment): Promise<string | undefined> => {
      if (isVideoMedia(att.name, att.mimeType)) {
        if (!botId || !allowDownloadAttach || !downloadAttachmentPreview) return undefined;
        const res = await downloadAttachmentPreview(
          att.id,
          { kind: 'bot', id: botId },
          {
            maxEdge: 512,
            nameHint: att.name,
          },
        ).catch(() => undefined);
        return res?.localUri;
      }
      if (att.localUri) return att.localUri;
      const cached = getCachedAttachmentThumbnailUri(att.id, activeHostId);
      if (cached) return cached;
      if (!botId || !allowDownloadAttach) return undefined;
      if (downloadAttachmentPreview) {
        const res = await downloadAttachmentPreview(att.id, { kind: 'bot', id: botId }, { nameHint: att.name });
        if (res.localUri) {
          cacheAttachmentThumbnailUri(att.id, res.localUri, activeHostId, {
            isPreview: res.preview,
            originalBytes: res.originalBytes || att.bytes,
          });
        }
        return res.localUri;
      }
      const res = await downloadAttachment(att.id, { kind: 'bot', id: botId });
      if (res.localUri) {
        cacheAttachmentThumbnailUri(att.id, res.localUri, activeHostId, {
          isPreview: false,
          originalBytes: res.bytes.byteLength,
        });
      }
      return res.localUri;
    },
    [activeHostId, allowDownloadAttach, botId, downloadAttachment, downloadAttachmentPreview],
  );

  const handleResolveOriginalAttachmentUri = useCallback(
    async (att: MobileChatAttachment): Promise<string | undefined> => {
      if (att.localUri) return att.localUri;
      const cachedEntry = getCachedAttachmentEntry(att.id, activeHostId);
      if (cachedEntry && !cachedEntry.isPreview) return cachedEntry.uri;
      if (!botId || !allowDownloadAttach) return undefined;
      const res = await downloadAttachment(att.id, { kind: 'bot', id: botId });
      if (res.localUri) {
        cacheAttachmentThumbnailUri(att.id, res.localUri, activeHostId, {
          isPreview: false,
          originalBytes: res.bytes.byteLength,
        });
      }
      return res.localUri;
    },
    [activeHostId, allowDownloadAttach, botId, downloadAttachment],
  );

  const handleOpenMessageAttachment = useCallback(
    async (att: MobileChatAttachment, resolvedUri?: string, siblingImages?: readonly MobileChatAttachment[]) => {
      if (!botId) return;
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
            mimeType: item.mimeType ?? 'image/jpeg',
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
                  const uri = await handleResolveAttachmentImageUri(item);
                  if (!uri) return undefined;
                  const entry = getCachedAttachmentEntry(item.id, activeHostId);
                  return {
                    uri,
                    isPreview: Boolean(entry?.isPreview),
                    originalBytes: entry?.originalBytes ?? item.bytes,
                  };
                },
            resolveOriginalUri:
              allowDownloadAttach && !alreadyOriginal ? () => handleResolveOriginalAttachmentUri(item) : undefined,
          };
        });
        const idx = siblingImages.findIndex((item) => item.id === activeAttachment.id);
        return { gallery, initialIndex: idx >= 0 ? idx : 0 };
      };

      const isSvg = (att.mimeType ?? '').toLowerCase() === 'image/svg+xml' || /\.svg$/i.test(att.name ?? '');
      if (isImageAttachment(att) && (resolvedUri || att.localUri)) {
        const uri = resolvedUri ?? att.localUri!;
        const cachedEntry = getCachedAttachmentEntry(att.id, activeHostId);
        const currentIsPreview = !att.localUri && Boolean(cachedEntry?.isPreview);
        let svgText: string | undefined;
        if (isSvg) {
          svgText = await FileSystem.readAsStringAsync(uri, {
            encoding: FileSystem.EncodingType.UTF8,
          }).catch(() => undefined);
          if (svgText && svgText.length > 512 * 1024) svgText = undefined;
        }
        const galleryMeta = buildImageGallery(att, uri, svgText);
        setArtifactPreview({
          name: att.name,
          mimeType: att.mimeType ?? (isSvg ? 'image/svg+xml' : 'image/jpeg'),
          kind: 'image',
          text: svgText,
          localUri: uri,
          caption: att.caption,
          width: att.width,
          height: att.height,
          isPreview: currentIsPreview,
          originalBytes: cachedEntry?.originalBytes ?? att.bytes,
          resolveOriginalUri:
            allowDownloadAttach && currentIsPreview ? () => handleResolveOriginalAttachmentUri(att) : undefined,
          ...galleryMeta,
        });
        return;
      }
      if (!allowDownloadAttach) return;
      const initialMime = att.mimeType ?? 'application/octet-stream';
      const initialKind = classifyArtifactPreviewKind(att.name, initialMime);
      const isVideo = initialKind === 'video';
      const preferCachedFile = isVideo || initialKind === 'pdf' || initialKind === 'image' || initialKind === 'binary';

      activeAttachmentDownloadRef.current?.abort();
      const controller = new AbortController();
      activeAttachmentDownloadRef.current = controller;

      // Open preview sheet immediately with live preparing/downloading progress so taps never feel frozen.
      const baseLoadingPayload: MobileArtifactPreviewPayload = {
        name: att.name,
        mimeType: initialMime,
        kind: initialKind,
        loading: true,
        downloadPhase: isVideo ? 'preparing' : 'downloading',
        totalBytes: att.bytes,
        onCancel: () => controller.abort(),
      };
      setArtifactPreview(baseLoadingPayload);

      try {
        const res = await downloadAttachment(att.id, { kind: 'bot', id: botId }, undefined, {
          nameHint: att.name,
          mimeHint: initialMime,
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
        if (res.localUri && isImageAttachment(att)) {
          cacheAttachmentThumbnailUri(att.id, res.localUri, activeHostId);
        }
        const kind = classifyArtifactPreviewKind(res.name, res.mimeType);
        const resIsSvg = (res.mimeType ?? '').toLowerCase() === 'image/svg+xml' || /\.svg$/i.test(res.name ?? '');
        const shouldDecodeText = kind === 'text' || kind === 'html' || (resIsSvg && res.bytes.byteLength <= 512 * 1024);
        const text =
          shouldDecodeText && res.bytes.byteLength > 0
            ? new TextDecoder().decode(res.bytes)
            : shouldDecodeText && res.localUri
              ? await FileSystem.readAsStringAsync(res.localUri, { encoding: FileSystem.EncodingType.UTF8 }).catch(
                  () => undefined,
                )
              : undefined;
        const galleryMeta =
          kind === 'image' && res.localUri ? buildImageGallery(att, res.localUri, resIsSvg ? text : undefined) : {};
        setArtifactPreview({
          name: res.name,
          mimeType: res.mimeType,
          kind,
          text,
          localUri: res.localUri,
          caption: att.caption,
          width: att.width,
          height: att.height,
          isTranscoded: res.transcoded,
          originalBytes: res.originalBytes ?? att.bytes,
          ...galleryMeta,
        });
      } catch (err) {
        if (controller.signal.aborted || (err instanceof RemoteProtocolError && err.code === 'TRANSFER_CANCELLED')) {
          return;
        }
        const msg = formatRemoteErrorMessage(err, language);
        setArtifactPreview({
          name: att.name,
          mimeType: initialMime,
          kind: initialKind,
          loading: false,
          errorText: msg,
          onRetry: () => void handleOpenMessageAttachment(att, resolvedUri, siblingImages),
        });
        flashNotice(msg);
      } finally {
        if (activeAttachmentDownloadRef.current === controller) {
          activeAttachmentDownloadRef.current = null;
        }
      }
    },
    [
      activeHostId,
      allowDownloadAttach,
      botId,
      downloadAttachment,
      flashNotice,
      handleResolveAttachmentImageUri,
      language,
      setArtifactPreview,
    ],
  );

  useEffect(() => {
    if (!botId || !resolvedSessionId) {
      setTurnChanges([]);
      setControlActions([]);
      return;
    }
    let cancelled = false;
    void Promise.all([
      listTurnChanges({ botId, sessionId: resolvedSessionId }).catch(() => []),
      listControlActions({ botId, sessionId: resolvedSessionId }).catch(() => []),
    ]).then(([changesList, actionsList]) => {
      if (cancelled) return;
      setTurnChanges(changesList);
      setControlActions(actionsList);
    });
    return () => {
      cancelled = true;
    };
  }, [
    botId,
    resolvedSessionId,
    messages.length,
    isStreaming,
    listTurnChanges,
    listControlActions,
    setControlActions,
    setTurnChanges,
  ]);

  const actionsByRunId = useMemo(() => {
    const map = new Map<string, MobileControlActionRecord[]>();
    for (const act of controlActions) {
      map.set(act.runId, [...(map.get(act.runId) ?? []), act]);
    }
    return map;
  }, [controlActions]);

  const handleUndoControlAction = useCallback(
    async (actionId: string) => {
      await undoControlAction(actionId);
      if (botId && resolvedSessionId) {
        const refreshed = await listControlActions({ botId, sessionId: resolvedSessionId }).catch(() => null);
        if (refreshed) setControlActions(refreshed);
      }
    },
    [botId, listControlActions, resolvedSessionId, setControlActions, undoControlAction],
  );

  const handleOpenInspector = useCallback(async () => {
    setShowInspector(true);
    if (botId) {
      const archived = await listArchivedConversations(botId).catch(() => []);
      setArchivedConversations(archived);
    }
  }, [botId, listArchivedConversations, setArchivedConversations, setShowInspector]);

  const handleInspectRun = useCallback(
    async (runId: string) => {
      setShowRunDetail(true);
      setLoadingRunDetail(true);
      setRunDetail(null);
      try {
        const detail = await inspectRunDetail(runId);
        setRunDetail(detail);
      } finally {
        setLoadingRunDetail(false);
      }
    },
    [inspectRunDetail, setLoadingRunDetail, setRunDetail, setShowRunDetail],
  );

  const changesByMessageId = useMemo(() => {
    const map = new Map<string, MobileTurnChangeSetSummary[]>();
    for (const cs of turnChanges) {
      const key = cs.anchorMessageId ?? '__tail__';
      map.set(key, [...(map.get(key) ?? []), cs]);
    }
    return map;
  }, [turnChanges]);

  const handleOpenDiff = useCallback(
    async (changeSetId: string) => {
      if (!botId || !resolvedSessionId) return;
      setShowDiffModal(true);
      setLoadingDiff(true);
      setDiffDetail(null);
      try {
        const detail = await getTurnChangeDetail({ botId, sessionId: resolvedSessionId, changeSetId });
        setDiffDetail(detail);
      } catch {
        setDiffDetail(null);
      } finally {
        setLoadingDiff(false);
      }
    },
    [botId, getTurnChangeDetail, resolvedSessionId, setDiffDetail, setLoadingDiff, setShowDiffModal],
  );

  const handleUndoDiff = useCallback(
    async (changeSetId: string) => {
      if (!botId || !resolvedSessionId || !canUndoDiff) return { ok: false };
      const res = await applyTurnChangeAction({
        botId,
        sessionId: resolvedSessionId,
        changeSetId,
        action: 'undo',
        confirmedHighRisk: true,
      });
      const refreshed = await listTurnChanges({ botId, sessionId: resolvedSessionId }).catch(() => null);
      if (refreshed) setTurnChanges(refreshed);
      return res;
    },
    [applyTurnChangeAction, botId, canUndoDiff, listTurnChanges, resolvedSessionId, setTurnChanges],
  );

  const handleReapplyDiff = useCallback(
    async (changeSetId: string) => {
      if (!botId || !resolvedSessionId || !canUndoDiff) return { ok: false };
      const res = await applyTurnChangeAction({
        botId,
        sessionId: resolvedSessionId,
        changeSetId,
        action: 'reapply',
        confirmedHighRisk: true,
      });
      const refreshed = await listTurnChanges({ botId, sessionId: resolvedSessionId }).catch(() => null);
      if (refreshed) setTurnChanges(refreshed);
      return res;
    },
    [applyTurnChangeAction, botId, canUndoDiff, listTurnChanges, resolvedSessionId, setTurnChanges],
  );

  useEffect(() => {
    const runIds = [...new Set(messages.filter((m) => m.role === 'assistant' && m.runId).map((m) => m.runId!))];
    const missing = runIds.filter((rid) => !requestedArtifactRunIdsRef.current.has(rid)).slice(-6);
    if (missing.length === 0) return;
    for (const rid of missing) requestedArtifactRunIdsRef.current.add(rid);
    let cancelled = false;
    void Promise.all(
      missing.map(async (rid) => {
        const list = await listRunArtifacts(rid).catch(() => []);
        return [rid, list] as const;
      }),
    ).then((pairs) => {
      if (cancelled) return;
      setArtifactsByRun((prev) => {
        const next = { ...prev };
        for (const [rid, list] of pairs) next[rid] = list;
        return next;
      });
    });
    return () => {
      cancelled = true;
    };
  }, [listRunArtifacts, messages, requestedArtifactRunIdsRef, setArtifactsByRun]);

  const handlePreviewArtifact = useCallback(
    async (runId: string, artifact: MobileArtifactRecord) => {
      const initialMime = artifact.mimeType ?? 'application/octet-stream';
      const initialKind = classifyArtifactPreviewKind(artifact.name, initialMime);
      const isVideo = initialKind === 'video';
      const preferCachedFile = isVideo || initialKind === 'pdf' || initialKind === 'image' || initialKind === 'binary';

      activeAttachmentDownloadRef.current?.abort();
      const controller = new AbortController();
      activeAttachmentDownloadRef.current = controller;

      const baseLoadingPayload: MobileArtifactPreviewPayload = {
        name: artifact.name,
        mimeType: initialMime,
        kind: initialKind,
        loading: true,
        downloadPhase: isVideo ? 'preparing' : 'downloading',
        totalBytes: artifact.bytes,
        onCancel: () => controller.abort(),
      };
      setArtifactPreview(baseLoadingPayload);
      setArtifactDownloadProgress({ artifactId: artifact.id, percent: 0 });
      try {
        const downloaded = await downloadArtifact(
          runId,
          artifact.id,
          (pct) => {
            if (!controller.signal.aborted) setArtifactDownloadProgress({ artifactId: artifact.id, percent: pct });
          },
          {
            nameHint: artifact.name,
            mimeHint: initialMime,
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
                totalBytes: details.totalBytes || artifact.bytes,
              });
            },
          },
        );
        if (controller.signal.aborted) return;
        const kind = classifyArtifactPreviewKind(downloaded.name, downloaded.mimeType);
        const targetUri = downloaded.localUri;
        const isSvgArtifact =
          (downloaded.mimeType ?? '').toLowerCase() === 'image/svg+xml' || /\.svg$/i.test(downloaded.name ?? '');
        const shouldDecodeText =
          kind === 'text' || kind === 'html' || (isSvgArtifact && downloaded.bytes.byteLength <= 512 * 1024);
        const text =
          shouldDecodeText && downloaded.bytes.byteLength > 0
            ? new TextDecoder().decode(downloaded.bytes)
            : shouldDecodeText && targetUri
              ? await FileSystem.readAsStringAsync(targetUri, { encoding: FileSystem.EncodingType.UTF8 }).catch(
                  () => undefined,
                )
              : undefined;
        setArtifactPreview({
          name: downloaded.name,
          mimeType: downloaded.mimeType,
          kind,
          text,
          localUri: targetUri,
          isTranscoded: downloaded.transcoded,
          originalBytes: downloaded.originalBytes ?? artifact.bytes,
        });
      } catch (err) {
        if (controller.signal.aborted || (err instanceof RemoteProtocolError && err.code === 'TRANSFER_CANCELLED')) {
          return;
        }
        const msg = formatRemoteErrorMessage(err, language);
        setArtifactPreview({
          name: artifact.name,
          mimeType: initialMime,
          kind: initialKind,
          loading: false,
          errorText: msg,
          onRetry: () => void handlePreviewArtifact(runId, artifact),
        });
        flashNotice(msg);
      } finally {
        if (activeAttachmentDownloadRef.current === controller) {
          activeAttachmentDownloadRef.current = null;
        }
        setArtifactDownloadProgress(null);
      }
    },
    [downloadArtifact, flashNotice, language, setArtifactDownloadProgress, setArtifactPreview],
  );

  const navigateToRouteRef = useRef(navigateToRoute);
  navigateToRouteRef.current = navigateToRoute;

  const handleOpenExecutorInspector = useCallback(
    (target: { entityKind: 'bot' | 'flow'; entityId: string; section: string }) => {
      if (target.entityKind === 'bot' && target.entityId === botId) {
        openInspectorSection(target.section);
        return;
      }
      if (target.entityKind === 'bot') {
        navigateToRouteRef.current(
          `/bots/${encodeURIComponent(target.entityId)}?inspector=${encodeURIComponent(target.section)}`,
        );
      } else {
        navigateToRouteRef.current(`/flows/${encodeURIComponent(target.entityId)}`);
      }
    },
    [botId, openInspectorSection],
  );

  const onOpenScheduleEditorRef = useRef(onOpenScheduleEditor);
  onOpenScheduleEditorRef.current = onOpenScheduleEditor;

  const handleOpenTriggerDetail = useCallback(
    (info: { trigger: MessageTriggerMeta; runId?: string }) => {
      if (info.runId) {
        void handleInspectRun(info.runId);
        return;
      }
      const openEditor = onOpenScheduleEditorRef.current;
      if (
        openEditor &&
        (info.trigger.kind === 'schedule' || info.trigger.kind === 'schedule_trial') &&
        info.trigger.sourceId
      ) {
        const matched = useFlowStore.getState().schedules.find((s) => s.id === info.trigger.sourceId);
        if (matched) openEditor(matched);
      }
    },
    [handleInspectRun],
  );

  return {
    handleListWorkspaceFiles,
    handleReadWorkspaceFile,
    localFilePreview,
    handleResolveLocalImage,
    handleResolveAttachmentImageUri,
    handleOpenMessageAttachment,
    actionsByRunId,
    handleUndoControlAction,
    handleOpenInspector,
    handleOpenExecutorInspector,
    handleInspectRun,
    handleOpenTriggerDetail,
    changesByMessageId,
    handleOpenDiff,
    handleUndoDiff,
    handleReapplyDiff,
    handlePreviewArtifact,
  };
}
