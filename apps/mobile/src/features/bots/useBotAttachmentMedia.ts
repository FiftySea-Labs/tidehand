import type React from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Linking, Platform, type TextInput } from 'react-native';
import {
  MOBILE_CONTEXT_CAPABILITY,
  RemoteProtocolError,
  type EffectiveAclView,
  type MobileLocationPrecision,
  type MobileLocationSnapshot,
} from '@tidehand/remote-protocol';
import type { PastedNativeError, PastedNativeFile } from '../../../modules/tidehand-composer-paste';
import { cacheAttachmentThumbnailUri } from '../../components/ChatAttachmentGallery';
import type { MobileToastTone } from '../../components/toast';
import { useRemoteActions } from '../../context/RemoteAppContext';
import type { MobileLanguage } from '../../i18n';
import { tMobile, translateMobile } from '../../i18n';
import { consumeLibraryComposerHandoffForBot, subscribeLibraryComposerHandoff } from '../library/libraryHandoffStore';
import { readCurrentDeviceLocation } from '../location/locationClient';
import { useLocationPreferences } from '../location/locationPreferences';
import { selectImageFromClipboard } from '../media/clipboardImage';
import {
  cleanupPastedTempUri,
  isOversizedPasteError,
  isPastedTempUri,
  MAX_PASTED_FILE_BYTES,
  normalizePastedNativeFiles,
} from '../media/composerPasteHelpers';
import { getLocalFileSize } from '../media/nativeFileIo';
import {
  readPickedFileBytes,
  selectDocumentFile,
  selectMediaFromLibrary,
  selectPhotoFromCamera,
  type PickedMobileAssetMeta,
} from '../media/pickerClient';
import { fetchMostRecentScreenshotAsset, useScreenshotQuickAttachEnabled } from '../media/screenshotQuickAttach';
import { MOBILE_MAX_UPLOAD_BYTES } from '../media/transferClient';
import { cleanupPreprocessedTempUri, preprocessMobileImageForUpload } from '../media/uploadImagePreprocess';
import { stopMobileSpeechTts } from '../media/mobileSpeechTts';
import { createVoiceDictationController, type VoiceDictationController } from '../media/voiceInput';
import { canCreateBotSession, canUploadBotAttachment, formatRemoteErrorMessage } from '../security/aclPermissions';
import {
  consumeIncomingShareForBot,
  formatIncomingShareText,
  subscribeIncomingShare,
} from '../share/incomingShareStore';
import {
  ATTACHMENT_UPLOAD_CONCURRENCY,
  MAX_DRAFT_ATTACHMENTS,
  appendDraftLine,
  computeRemainingAttachmentSlots,
  isImageAttachmentDescriptor,
} from './bot-chat-helpers';
import type { ComposerAttachmentItem } from './botChatScreenStyles';

export interface UseBotAttachmentMediaOptions {
  botId: string | undefined;
  projectId?: string;
  activeHostId: string | undefined;
  language: MobileLanguage;
  canChat: boolean;
  effectiveAcl: EffectiveAclView | null;
  sessionVisibility?: 'private' | 'shared';
  hostCapabilities?: ReadonlySet<string>;
  inputRef: React.RefObject<TextInput | null>;
  setDraft: React.Dispatch<React.SetStateAction<string>>;
  setSessionId: React.Dispatch<React.SetStateAction<string | undefined>>;
  onSessionResolved?: (sessionId: string) => void;
  setShowAttachSheet: React.Dispatch<React.SetStateAction<boolean>>;
  flashNotice: (text: string, tone?: MobileToastTone) => void;
}

export function useBotAttachmentMedia(options: UseBotAttachmentMediaOptions) {
  const {
    botId,
    projectId,
    activeHostId,
    language,
    canChat,
    effectiveAcl,
    sessionVisibility,
    hostCapabilities,
    inputRef,
    setDraft,
    setSessionId,
    onSessionResolved,
    setShowAttachSheet,
    flashNotice,
  } = options;
  const { uploadAttachment, createBotConversation, loadBotConversation } = useRemoteActions();

  const [attachments, setAttachments] = useState<ComposerAttachmentItem[]>([]);
  const [attachedLocation, setAttachedLocation] = useState<MobileLocationSnapshot | null>(null);
  const [locatingAttachment, setLocatingAttachment] = useState(false);
  const [showScreenshotPill, setShowScreenshotPill] = useState(false);
  const [voiceListening, setVoiceListening] = useState(false);

  const screenshotTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const screenshotCapturedAtRef = useRef<number>(0);
  const voiceCtrlRef = useRef<VoiceDictationController | null>(null);
  const mountedRef = useRef(true);
  const activeBotIdRef = useRef<string | undefined>(botId);
  const attachmentsRef = useRef<ComposerAttachmentItem[]>(attachments);
  attachmentsRef.current = attachments;
  const locationPrefs = useLocationPreferences();
  const hostSupportsLocation =
    !hostCapabilities || hostCapabilities.size === 0 || hostCapabilities.has(MOBILE_CONTEXT_CAPABILITY);
  const isSharedSession = sessionVisibility === 'shared';
  const effectiveLocationEnabled = locationPrefs.enabled && !isSharedSession && hostSupportsLocation;
  const screenshotQuickAttachEnabled = useScreenshotQuickAttachEnabled();

  // Clear any staged draft location immediately when entering a shared session or legacy host.
  useEffect(() => {
    if (!effectiveLocationEnabled) {
      setAttachedLocation(null);
    }
  }, [effectiveLocationEnabled]);

  useEffect(() => {
    mountedRef.current = true;
    voiceCtrlRef.current = createVoiceDictationController({
      onListeningChange: (listening) => {
        if (mountedRef.current) setVoiceListening(listening);
      },
      onBeforeStart: stopMobileSpeechTts,
    });
    return () => {
      mountedRef.current = false;
      for (const item of attachmentsRef.current) {
        item.abort?.abort();
        if (isPastedTempUri(item.uri)) {
          void cleanupPastedTempUri(item.uri);
        }
      }
      voiceCtrlRef.current?.dispose();
      voiceCtrlRef.current = null;
      if (screenshotTimerRef.current) {
        clearTimeout(screenshotTimerRef.current);
        screenshotTimerRef.current = null;
      }
    };
  }, []);

  // Abort in-flight uploads and reset draft attachment/location/voice state when switching BOTs.
  useEffect(() => {
    if (activeBotIdRef.current === botId) return;
    for (const item of attachmentsRef.current) {
      item.abort?.abort();
      if (isPastedTempUri(item.uri)) {
        void cleanupPastedTempUri(item.uri);
      }
    }
    activeBotIdRef.current = botId;
    setAttachments([]);
    setAttachedLocation(null);
    voiceCtrlRef.current?.stop();
  }, [botId]);

  const uploadAssetForItem = useCallback(
    async (localId: string, asset: PickedMobileAssetMeta, abort: AbortController) => {
      const targetBotId = botId;
      if (!targetBotId) return;
      const isStale = () => abort.signal.aborted || !mountedRef.current || activeBotIdRef.current !== targetBotId;
      let tempOutputUri: string | undefined;
      try {
        const prepared = asset.isImage
          ? await preprocessMobileImageForUpload({
              uri: asset.uri,
              name: asset.name,
              mimeType: asset.mimeType,
              size: asset.fileSize,
              width: asset.width,
              height: asset.height,
              skipUploadPreprocess: asset.skipUploadPreprocess,
            })
          : { uri: asset.uri, name: asset.name, mimeType: asset.mimeType, isTempOutput: false };
        if (prepared.isTempOutput) {
          tempOutputUri = prepared.uri;
        }
        if (isStale()) return;
        const preflightSize =
          (typeof prepared.size === 'number' && prepared.size > 0 ? prepared.size : undefined) ??
          (typeof asset.fileSize === 'number' && asset.fileSize > 0 ? asset.fileSize : undefined) ??
          (await getLocalFileSize(prepared.uri));
        if (isStale()) return;
        if (typeof preflightSize === 'number' && preflightSize > MOBILE_MAX_UPLOAD_BYTES) {
          throw new RemoteProtocolError('ATTACHMENT_TOO_LARGE', { maxBytes: MOBILE_MAX_UPLOAD_BYTES });
        }
        const bytes = await readPickedFileBytes(prepared.uri);
        if (isStale()) return;
        setAttachments((prev) =>
          prev.map((item) =>
            item.localId === localId ? { ...item, status: 'uploading', percent: 0, errorMessage: undefined } : item,
          ),
        );
        const uploaded = await uploadAttachment(
          { kind: 'bot', id: targetBotId },
          { name: prepared.name, mimeType: prepared.mimeType, bytes },
          {
            signal: abort.signal,
            onProgress: (p) => {
              if (isStale()) return;
              setAttachments((prev) =>
                prev.map((item) => (item.localId === localId ? { ...item, percent: p.percent } : item)),
              );
            },
          },
        );
        if (isStale()) return;
        if (!uploaded?.id) {
          throw new Error('UPLOAD_COMMIT_EMPTY');
        }
        if (prepared.mimeType?.startsWith('image/') && asset.uri) {
          cacheAttachmentThumbnailUri(uploaded.id, asset.uri, activeHostId);
        } else if (isPastedTempUri(asset.uri)) {
          void cleanupPastedTempUri(asset.uri);
        }
        setAttachments((prev) =>
          prev.map((item) =>
            item.localId === localId
              ? {
                  ...item,
                  name: prepared.name,
                  status: 'ready',
                  percent: 100,
                  attachmentId: uploaded.id,
                  errorMessage: undefined,
                  abort: undefined,
                }
              : item,
          ),
        );
      } catch (err) {
        if (isStale()) return;
        const formatted = formatRemoteErrorMessage(err, language);
        const reason = formatted || translateMobile(language, 'chatUploadFailed');
        setAttachments((prev) =>
          prev.map((item) =>
            item.localId === localId ? { ...item, status: 'error', errorMessage: reason, abort: undefined } : item,
          ),
        );
        const isKnownFriendly =
          err instanceof RemoteProtocolError ||
          (err instanceof Error && (err.message === 'ATTACHMENT_TOO_LARGE' || err.message === 'ATTACHMENT_EMPTY'));
        flashNotice(isKnownFriendly ? reason : `${translateMobile(language, 'chatUploadFailed')}: ${reason}`, 'error');
      } finally {
        if (tempOutputUri) {
          void cleanupPreprocessedTempUri(tempOutputUri);
        }
      }
    },
    [activeHostId, botId, flashNotice, language, uploadAttachment],
  );

  const enqueuePickedAssets = useCallback(
    async (assets: readonly PickedMobileAssetMeta[]) => {
      const targetBotId = botId;
      if (!targetBotId || !mountedRef.current) return;
      const remaining = computeRemainingAttachmentSlots(attachmentsRef.current.length);
      if (remaining <= 0) {
        flashNotice(tMobile(language, 'mobile.bots.attachmentLimitReached', { max: MAX_DRAFT_ATTACHMENTS }), 'warning');
        return;
      }
      const batch = assets.slice(0, remaining);
      if (assets.length > remaining) {
        flashNotice(tMobile(language, 'mobile.bots.attachmentLimitReached', { max: MAX_DRAFT_ATTACHMENTS }), 'warning');
      }

      const queued = batch.map((picked) => ({
        localId: `att-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        picked,
        abort: new AbortController(),
      }));

      // Show optimistic chips + thumbnails immediately before reading & hashing bytes (P5).
      setAttachments((prev) => [
        ...prev,
        ...queued.map(({ localId, picked, abort }) => ({
          localId,
          name: picked.name,
          status: 'preparing' as const,
          percent: 0,
          uri: picked.uri,
          isImage: picked.isImage,
          sourceAsset: picked,
          abort,
        })),
      ]);

      // Upload at most 2 attachments concurrently to avoid saturating mobile bandwidth/memory.
      let cursor = 0;
      const workers = Array.from({ length: Math.min(ATTACHMENT_UPLOAD_CONCURRENCY, queued.length) }, async () => {
        while (cursor < queued.length) {
          if (!mountedRef.current || activeBotIdRef.current !== targetBotId) break;
          const current = queued[cursor++];
          if (!current) break;
          await uploadAssetForItem(current.localId, current.picked, current.abort);
        }
      });
      await Promise.all(workers);
    },
    [botId, flashNotice, language, uploadAssetForItem],
  );

  const handleAttachLocation = useCallback(
    async (precision: MobileLocationPrecision) => {
      setShowAttachSheet(false);
      if (isSharedSession || !hostSupportsLocation) {
        return;
      }
      if (!locationPrefs.enabled) {
        flashNotice(tMobile(language, 'mobile.bots.locationDisabledInSettings'), 'info');
        return;
      }
      if (locatingAttachment) return;
      setLocatingAttachment(true);
      try {
        const reading = await readCurrentDeviceLocation({ precision, mayAskPermission: true });
        if (reading.status === 'found') {
          setAttachedLocation(reading.snapshot);
          return;
        }
        if (reading.status === 'blocked') {
          Alert.alert(
            tMobile(language, 'mobile.inbox.locationBlockedTitle'),
            tMobile(language, 'mobile.inbox.locationBlockedMessage'),
            [
              { text: tMobile(language, 'mobile.inbox.decline'), style: 'cancel' },
              {
                text: tMobile(language, 'mobile.inbox.locationOpenSettings'),
                onPress: () => void Linking.openSettings().catch(() => {}),
              },
            ],
          );
          return;
        }
        flashNotice(tMobile(language, 'mobile.bots.locationFailed'), 'error');
      } finally {
        setLocatingAttachment(false);
      }
    },
    [
      flashNotice,
      hostSupportsLocation,
      isSharedSession,
      language,
      locatingAttachment,
      locationPrefs.enabled,
      setShowAttachSheet,
    ],
  );

  const dismissScreenshotPill = useCallback(() => {
    if (screenshotTimerRef.current) {
      clearTimeout(screenshotTimerRef.current);
      screenshotTimerRef.current = null;
    }
    setShowScreenshotPill(false);
  }, []);

  const handleAttachRecentScreenshot = useCallback(async () => {
    dismissScreenshotPill();
    if (!botId) return;
    const result = await fetchMostRecentScreenshotAsset(screenshotCapturedAtRef.current);
    if (!result.ok) {
      if (result.code === 'PERMISSION_DENIED') {
        Alert.alert(
          tMobile(language, 'mobile.bots.screenshotPermissionDeniedTitle'),
          tMobile(language, 'mobile.bots.screenshotPermissionDeniedBody'),
          [
            { text: tMobile(language, 'mobile.inbox.decline'), style: 'cancel' },
            {
              text: tMobile(language, 'mobile.inbox.locationOpenSettings'),
              onPress: () => void Linking.openSettings().catch(() => {}),
            },
          ],
        );
        return;
      }
      if (result.code === 'LIMITED_LIBRARY') {
        flashNotice(tMobile(language, 'mobile.bots.screenshotLimitedLibraryHint'), 'info');
        return;
      }
      flashNotice(tMobile(language, 'mobile.bots.screenshotAttachFailed'), 'error');
      return;
    }
    await enqueuePickedAssets([result.asset]);
  }, [botId, dismissScreenshotPill, enqueuePickedAssets, flashNotice, language]);

  // Foreground screenshot quick-attach listener (P1-2): never reads photos until user taps the pill.
  useEffect(() => {
    if (!canChat || !screenshotQuickAttachEnabled || Platform.OS === 'web') {
      setShowScreenshotPill(false);
      return;
    }
    let sub: { remove(): void } | undefined;
    let active = true;
    void import('expo-screen-capture')
      .then((ScreenCapture) => {
        if (!active || typeof ScreenCapture.addScreenshotListener !== 'function') return;
        sub = ScreenCapture.addScreenshotListener(() => {
          screenshotCapturedAtRef.current = Date.now();
          setShowScreenshotPill(true);
          if (screenshotTimerRef.current) clearTimeout(screenshotTimerRef.current);
          screenshotTimerRef.current = setTimeout(() => {
            screenshotTimerRef.current = null;
            setShowScreenshotPill(false);
          }, 6_000);
        });
      })
      .catch(() => {});
    return () => {
      active = false;
      sub?.remove();
      if (screenshotTimerRef.current) {
        clearTimeout(screenshotTimerRef.current);
        screenshotTimerRef.current = null;
      }
    };
  }, [canChat, screenshotQuickAttachEnabled]);

  const handlePastedFiles = useCallback(
    async (files: readonly PastedNativeFile[]) => {
      if (!botId || !mountedRef.current) return;
      const normalized = normalizePastedNativeFiles(files, { maxBytes: MAX_PASTED_FILE_BYTES });
      for (const oversized of normalized.rejectedOversized) {
        void cleanupPastedTempUri(oversized.uri);
      }
      if (normalized.rejectedOversized.length > 0) {
        flashNotice(
          tMobile(language, 'mobile.bots.pastedFileTooLarge', {
            maxMb: Math.round(MAX_PASTED_FILE_BYTES / (1024 * 1024)),
          }),
          'error',
        );
      }
      if (normalized.accepted.length === 0) return;
      const remaining = computeRemainingAttachmentSlots(attachmentsRef.current.length);
      if (remaining < normalized.accepted.length) {
        for (const dropped of normalized.accepted.slice(Math.max(0, remaining))) {
          void cleanupPastedTempUri(dropped.uri);
        }
      }
      await enqueuePickedAssets(normalized.accepted);
    },
    [botId, enqueuePickedAssets, flashNotice, language],
  );

  const handlePasteError = useCallback(
    (err: PastedNativeError) => {
      if (isOversizedPasteError(err)) {
        flashNotice(
          tMobile(language, 'mobile.bots.pastedFileTooLarge', {
            maxMb: Math.round(MAX_PASTED_FILE_BYTES / (1024 * 1024)),
          }),
          'error',
        );
        return;
      }
      flashNotice(tMobile(language, 'mobile.bots.pasteReadFailed'), 'error');
    },
    [flashNotice, language],
  );

  const handlePickAndUpload = useCallback(
    async (kind: 'camera' | 'library' | 'file' | 'clipboard') => {
      setShowAttachSheet(false);
      if (!botId) return;
      const remaining = computeRemainingAttachmentSlots(attachments.length);
      if (remaining <= 0) {
        flashNotice(tMobile(language, 'mobile.bots.attachmentLimitReached', { max: MAX_DRAFT_ATTACHMENTS }), 'warning');
        return;
      }
      let pickedList: PickedMobileAssetMeta[] = [];
      try {
        if (kind === 'library') {
          pickedList = await selectMediaFromLibrary(Math.min(4, remaining));
        } else {
          const single =
            kind === 'camera'
              ? await selectPhotoFromCamera()
              : kind === 'clipboard'
                ? await selectImageFromClipboard()
                : await selectDocumentFile();
          if (single) pickedList = [single];
        }
      } catch (err) {
        const code = err instanceof Error ? err.message : '';
        if (code === 'CLIPBOARD_NO_IMAGE') {
          flashNotice(tMobile(language, 'mobile.bots.noImageFoundInClipboard'), 'info');
        } else if (code === 'CLIPBOARD_IMAGE_TOO_LARGE') {
          flashNotice(
            tMobile(language, 'mobile.bots.pastedFileTooLarge', {
              maxMb: Math.round(MAX_PASTED_FILE_BYTES / (1024 * 1024)),
            }),
            'error',
          );
        } else if (code === 'CLIPBOARD_READ_FAILED') {
          flashNotice(tMobile(language, 'mobile.bots.pasteReadFailed'), 'error');
        } else if (code === 'DOCUMENT_PICKER_BUSY') {
          flashNotice(tMobile(language, 'mobile.bots.documentPickerBusy'), 'info');
        } else {
          flashNotice(
            formatRemoteErrorMessage(err, language) || translateMobile(language, 'chatUploadFailed'),
            'error',
          );
        }
        return;
      }
      if (pickedList.length === 0) return;
      await enqueuePickedAssets(pickedList);
    },
    [attachments.length, botId, enqueuePickedAssets, flashNotice, language, setShowAttachSheet],
  );

  const latestRef = useRef({
    projectId,
    effectiveAcl,
    language,
    flashNotice,
    setDraft,
    setSessionId,
    onSessionResolved,
    createBotConversation,
    loadBotConversation,
    enqueuePickedAssets,
  });
  latestRef.current = {
    projectId,
    effectiveAcl,
    language,
    flashNotice,
    setDraft,
    setSessionId,
    onSessionResolved,
    createBotConversation,
    loadBotConversation,
    enqueuePickedAssets,
  };

  // Claim any incoming OS share batch destined for this BOT (P2-1).
  useEffect(() => {
    if (!botId) return;
    const claim = () => {
      const batch = consumeIncomingShareForBot(botId);
      if (!batch) return;
      const latest = latestRef.current;
      const sharedText = formatIncomingShareText(batch);
      if (sharedText) {
        latest.setDraft((prev) => appendDraftLine(prev, sharedText));
      }
      if (batch.files.length > 0 && canUploadBotAttachment(latest.effectiveAcl, botId)) {
        const assets: PickedMobileAssetMeta[] = batch.files.map((file) => ({
          name: file.name,
          mimeType: file.mimeType,
          uri: file.uri,
          isImage: file.isImage,
        }));
        void latest.enqueuePickedAssets(assets);
      }
    };
    claim();
    return subscribeIncomingShare(claim);
  }, [botId]);

  // Claim any pre-staged Workspace Library handoff destined for this BOT (Phase 2).
  useEffect(() => {
    if (!botId) return;
    const claimLibrary = () => {
      const handoff = consumeLibraryComposerHandoffForBot(botId);
      if (!handoff) return;
      const latest = latestRef.current;
      if (handoff.sessionMode === 'new' && canCreateBotSession(latest.effectiveAcl, botId)) {
        void latest
          .createBotConversation(botId, undefined, latest.projectId ? { projectId: latest.projectId } : undefined)
          .then((created) => {
            if (!mountedRef.current || activeBotIdRef.current !== botId) return;
            if (created?.id) {
              latestRef.current.setSessionId(created.id);
              latestRef.current.onSessionResolved?.(created.id);
              void latestRef.current.loadBotConversation(botId, created.id);
            }
          })
          .catch(() => {});
      }
      if (handoff.note?.trim()) {
        const noteText = handoff.note.trim();
        latest.setDraft((prev) => appendDraftLine(prev, noteText));
      }
      const att = handoff.attachment;
      const isImg = isImageAttachmentDescriptor({ kind: att.kind, mimeType: att.mimeType });
      let limitHit = false;
      setAttachments((prev) => {
        if (prev.some((existing) => existing.attachmentId === att.id)) return prev;
        if (prev.length >= MAX_DRAFT_ATTACHMENTS) {
          limitHit = true;
          return prev;
        }
        return [
          ...prev,
          {
            localId: `lib-${handoff.id}`,
            name: att.name,
            status: 'ready',
            percent: 100,
            isImage: isImg,
            attachmentId: att.id,
          },
        ];
      });
      if (limitHit) {
        latest.flashNotice(
          tMobile(latest.language, 'mobile.bots.attachmentLimitReached', { max: MAX_DRAFT_ATTACHMENTS }),
        );
      }
    };
    claimLibrary();
    return subscribeLibraryComposerHandoff(claimLibrary);
  }, [botId]);

  const retryAttachment = useCallback(
    (localId: string) => {
      const target = attachments.find((a) => a.localId === localId);
      if (!target?.sourceAsset) return;
      const abort = new AbortController();
      setAttachments((prev) =>
        prev.map((item) =>
          item.localId === localId
            ? { ...item, status: 'preparing', percent: 0, errorMessage: undefined, abort }
            : item,
        ),
      );
      void uploadAssetForItem(localId, target.sourceAsset, abort);
    },
    [attachments, uploadAssetForItem],
  );

  const removeAttachment = useCallback((localId: string) => {
    setAttachments((prev) => {
      const target = prev.find((a) => a.localId === localId);
      target?.abort?.abort();
      if (isPastedTempUri(target?.uri)) {
        void cleanupPastedTempUri(target?.uri);
      }
      return prev.filter((a) => a.localId !== localId);
    });
  }, []);

  const voiceDictatedRef = useRef(false);
  const stopVoiceDictation = useCallback(() => {
    voiceCtrlRef.current?.stop();
  }, []);

  const handleVoiceToggle = useCallback(async () => {
    const ctrl = voiceCtrlRef.current;
    if (!ctrl) return;
    const targetBotId = activeBotIdRef.current;
    await ctrl.toggle({
      language,
      onTranscript: (text) => {
        if (!mountedRef.current || activeBotIdRef.current !== targetBotId) return;
        if (text.trim()) voiceDictatedRef.current = true;
        setDraft(text);
      },
      onKeyboardFallback: () => {
        inputRef.current?.focus();
        flashNotice(translateMobile(language, 'chatVoiceKeyboardHint'));
      },
      onError: (err) => {
        if (!mountedRef.current) return;
        if (err instanceof Error) {
          flashNotice(err.message || translateMobile(language, 'chatVoiceKeyboardHint'), 'error');
          return;
        }
        if (err.error !== 'aborted' && err.error !== 'no-speech') {
          flashNotice(err.message || translateMobile(language, 'chatVoiceKeyboardHint'), 'error');
        }
      },
    });
  }, [flashNotice, inputRef, language, setDraft]);

  const stagedMentionAttachments = useMemo(
    () =>
      attachments
        .filter((a) => a.status === 'ready' && a.attachmentId)
        .map((a) => ({
          id: a.attachmentId!,
          name: a.name,
          mimeType: a.sourceAsset?.mimeType,
          kind: (a.isImage ? 'image' : 'file') as 'image' | 'file',
        })),
    [attachments],
  );
  const stagedAttachmentMimeById = useMemo(
    () => new Map(stagedMentionAttachments.map((a) => [a.id, a.mimeType ?? ''])),
    [stagedMentionAttachments],
  );
  const readyAttachmentIds = useMemo(
    () => attachments.filter((a) => a.status === 'ready' && a.attachmentId).map((a) => a.attachmentId!),
    [attachments],
  );
  const hasUploadingAttachment = attachments.some((a) => a.status === 'preparing' || a.status === 'uploading');

  return {
    attachments,
    setAttachments,
    attachedLocation,
    setAttachedLocation,
    locationEnabled: effectiveLocationEnabled,
    showScreenshotPill,
    dismissScreenshotPill,
    voiceListening,
    stagedMentionAttachments,
    stagedAttachmentMimeById,
    readyAttachmentIds,
    hasUploadingAttachment,
    handleAttachLocation,
    handleAttachRecentScreenshot,
    handlePickAndUpload,
    handlePastedFiles,
    handlePasteError,
    retryAttachment,
    removeAttachment,
    handleVoiceToggle,
    stopVoiceDictation,
    voiceDictatedRef,
  };
}
