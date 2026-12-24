import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Keyboard, Platform, Share } from 'react-native';
import * as FileSystem from 'expo-file-system';
import { isFileSharingAvailable, shareFileSafely } from '../media/safeSharing';
import { buildConversationShareHtml, type ShareCardAttachment, type ShareCardMessage } from '@tidehand/composer-kit';
import { createCardActionDisplayOptions } from '@tidehand/i18n';
import { collectA2uiBlocksFromMessages, resolveUserMessagePlainDisplayText } from '@tidehand/remote-protocol';
import { isImageAttachment } from '../../components/ChatAttachmentGallery';
import type { ConversationShareSvgHandle } from '../../components/bot-chat/ConversationShareSvg';
import { writeConversationSharePngTemp } from '../../components/bot-chat/ConversationShareWebView';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import type { MobileGroupMessage } from '../groups/groupChatStore';
import type { MobileChatAttachment } from './botChatStore';
import { formatMobileMessageShareText } from './messageActionBarModel';
import {
  mapMobileThemeToShareColors,
  projectMobileGroupShareMessages,
  toggleShareSelectAll,
  toggleShareSelectionId,
  type MobileShareableMessage,
  type MobileShareChoiceTarget,
  type MobileShareSelectionState,
} from './mobileConversationShareModel';
import {
  cancelNativeShareSnapshot,
  exportConversationSharePngWithFallback,
  normalizeShareExportErrorCode,
} from './nativeShareSnapshot';

const MAX_EMBEDDED_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_EMBEDDED_IMAGE_BYTES = 8 * 1024 * 1024;
const SHARE_CARD_MOBILE_WIDTH = 390;

export interface UseMobileConversationShareOptions {
  messages: readonly MobileShareableMessage[];
  conversationTitle?: string;
  language: MobileLanguage;
  /** Entity + session key; changing it resets active multi-select mode and cancels in-flight exports. */
  resetKey?: string;
  onResolveImageUri?: (att: MobileChatAttachment) => Promise<string | undefined>;
  onNotice: (text: string) => void;
}

export interface MobileConversationShareController {
  choiceVisible: boolean;
  selectMode: boolean;
  selectedCount: number;
  allSelected: boolean;
  busy: boolean;
  shareSelection: MobileShareSelectionState;
  svgExporterRef: React.RefObject<ConversationShareSvgHandle | null>;
  openShareChoice: (target: MobileShareChoiceTarget) => void;
  closeChoice: () => void;
  handleChoiceDismiss: () => void;
  handleShareText: () => void;
  handleChooseLongImage: () => void;
  cancelSelection: () => void;
  toggleSelectAll: () => void;
  generateAndShareImage: (resolveImageUriOverride?: (att: MobileChatAttachment) => Promise<string | undefined>) => void;
}

function estimateBase64Bytes(base64Payload: string): number {
  return Math.floor((base64Payload.length * 3) / 4);
}

async function resolveAttachmentForCard(
  att: MobileChatAttachment,
  budget: { remainingBytes: number },
  onResolveImageUri?: (att: MobileChatAttachment) => Promise<string | undefined>,
): Promise<ShareCardAttachment> {
  if (!isImageAttachment(att) || budget.remainingBytes <= 0) {
    return { kind: 'file', name: att.name };
  }
  try {
    const uri = att.localUri ?? (onResolveImageUri ? await onResolveImageUri(att) : undefined);
    if (!uri || (!uri.startsWith('file://') && !uri.startsWith('data:image/'))) {
      return { kind: 'file', name: att.name };
    }
    if (uri.startsWith('data:image/')) {
      const commaIdx = uri.indexOf(',');
      const payload = commaIdx >= 0 ? uri.slice(commaIdx + 1) : uri;
      const approxBytes = estimateBase64Bytes(payload);
      if (approxBytes > MAX_EMBEDDED_IMAGE_BYTES || approxBytes > budget.remainingBytes) {
        return { kind: 'file', name: att.name };
      }
      budget.remainingBytes -= approxBytes;
      return { kind: 'image', name: att.name, dataUri: uri };
    }
    const info = await FileSystem.getInfoAsync(uri);
    if (!info.exists || ('size' in info && typeof info.size === 'number' && info.size > MAX_EMBEDDED_IMAGE_BYTES)) {
      return { kind: 'file', name: att.name };
    }
    const knownSize = 'size' in info && typeof info.size === 'number' ? info.size : undefined;
    if (knownSize !== undefined && knownSize > budget.remainingBytes) {
      return { kind: 'file', name: att.name };
    }
    const base64 = await FileSystem.readAsStringAsync(uri, {
      encoding: FileSystem.EncodingType.Base64,
    });
    const decodedBytes = Math.max(knownSize ?? 0, estimateBase64Bytes(base64));
    if (decodedBytes > MAX_EMBEDDED_IMAGE_BYTES || decodedBytes > budget.remainingBytes) {
      return { kind: 'file', name: att.name };
    }
    budget.remainingBytes -= decodedBytes;
    const mime = att.mimeType?.startsWith('image/') ? att.mimeType : 'image/png';
    return { kind: 'image', name: att.name, dataUri: `data:${mime};base64,${base64}` };
  } catch {
    return { kind: 'file', name: att.name };
  }
}

/**
 * Coordinates TideHand Mobile's two-choice conversation share flow (instant OS text share
 * and multi-message long-image PNG export) across both 1:1 BOT and Group Chat screens.
 */
export function useMobileConversationShare(
  options: UseMobileConversationShareOptions,
): MobileConversationShareController {
  const { messages, conversationTitle, language, resetKey, onResolveImageUri, onNotice } = options;
  const { theme } = useMobileTheme();
  const [choiceTarget, setChoiceTarget] = useState<MobileShareChoiceTarget | null>(null);
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const svgExporterRef = useRef<ConversationShareSvgHandle | null>(null);
  const mountedRef = useRef(true);
  const exportSeqRef = useRef(0);
  const pendingShareTextRef = useRef<{ message: string; title?: string } | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      exportSeqRef.current += 1;
      pendingShareTextRef.current = null;
      cancelNativeShareSnapshot();
      svgExporterRef.current?.cancel();
    };
  }, []);

  useEffect(() => {
    exportSeqRef.current += 1;
    pendingShareTextRef.current = null;
    cancelNativeShareSnapshot();
    svgExporterRef.current?.cancel();
    setChoiceTarget(null);
    setSelectMode(false);
    setSelectedIds([]);
    setBusy(false);
  }, [resetKey]);

  const allShareableIds = useMemo(() => messages.map((m) => m.id), [messages]);
  const selectedIdSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const allSelected = allShareableIds.length > 0 && allShareableIds.every((id) => selectedIdSet.has(id));

  const openShareChoice = useCallback((target: MobileShareChoiceTarget) => {
    Keyboard.dismiss();
    setChoiceTarget(target);
  }, []);

  const closeChoice = useCallback(() => {
    setChoiceTarget(null);
  }, []);

  const invokeOsTextShare = useCallback(
    (payload: { message: string; title?: string }) => {
      void Share.share(
        payload.title ? { message: payload.message, title: payload.title } : { message: payload.message },
      ).catch(() => {
        if (mountedRef.current) {
          onNotice(tMobile(language, 'mobile.workspace.couldNotOpenShareSheet'));
        }
      });
    },
    [language, onNotice],
  );

  const handleChoiceDismiss = useCallback(() => {
    const pending = pendingShareTextRef.current;
    if (!pending) return;
    pendingShareTextRef.current = null;
    if (mountedRef.current) {
      invokeOsTextShare(pending);
    }
  }, [invokeOsTextShare]);

  const handleShareText = useCallback(() => {
    const target = choiceTarget;
    if (!target) return;
    const clean = formatMobileMessageShareText(target.text, language);
    if (!clean) return;
    const payload = target.shareTitle ? { message: clean, title: target.shareTitle } : { message: clean };
    // On iOS, wait for SafeModal/KeyboardAwareBottomSheet native `onDismiss` before presenting
    // UIActivityViewController so modal dismissal never swallows the share sheet.
    if (Platform.OS === 'ios') {
      pendingShareTextRef.current = payload;
    } else {
      invokeOsTextShare(payload);
    }
  }, [choiceTarget, invokeOsTextShare]);

  const handleChooseLongImage = useCallback(() => {
    const target = choiceTarget;
    if (!target) return;
    pendingShareTextRef.current = null;
    setSelectMode(true);
    setSelectedIds([target.id]);
  }, [choiceTarget]);

  const toggleMessage = useCallback((id: string) => {
    setSelectedIds((prev) => toggleShareSelectionId(prev, id));
  }, []);

  const toggleSelectAll = useCallback(() => {
    setSelectedIds((prev) => toggleShareSelectAll(prev, allShareableIds));
  }, [allShareableIds]);

  const cancelSelection = useCallback(() => {
    exportSeqRef.current += 1;
    cancelNativeShareSnapshot();
    svgExporterRef.current?.cancel();
    setBusy(false);
    setSelectMode(false);
    setSelectedIds([]);
  }, []);

  const generateAndShareImage = useCallback(
    (resolveImageUriOverride?: (att: MobileChatAttachment) => Promise<string | undefined>) => {
      if (busy || selectedIds.length === 0) return;
      const idSet = new Set(selectedIds);
      const chosen = messages.filter((m) => idSet.has(m.id));
      if (chosen.length === 0) return;
      const resolver = resolveImageUriOverride ?? onResolveImageUri;
      const seq = exportSeqRef.current + 1;
      exportSeqRef.current = seq;
      const isCurrent = () => mountedRef.current && exportSeqRef.current === seq;

      setBusy(true);
      void (async () => {
        try {
          const available = await isFileSharingAvailable();
          if (!isCurrent()) return;
          if (!available) {
            onNotice(tMobile(language, 'mobile.workspace.systemSharingIsUnavailableOn'));
            return;
          }
          const budget = { remainingBytes: MAX_TOTAL_EMBEDDED_IMAGE_BYTES };
          const cardMessages: ShareCardMessage[] = [];
          for (const msg of chosen) {
            let cardAttachments: ShareCardAttachment[] | undefined;
            if (msg.attachments?.length) {
              cardAttachments = [];
              for (const att of msg.attachments) {
                cardAttachments.push(await resolveAttachmentForCard(att, budget, resolver));
                if (!isCurrent()) return;
              }
            }
            cardMessages.push({
              id: msg.id,
              role: msg.role,
              senderName: msg.senderName,
              text: msg.text,
              createdAt: msg.createdAt,
              attachments: cardAttachments,
            });
          }

          if (!isCurrent()) return;
          const colors = mapMobileThemeToShareColors(theme);
          const brandName = tMobile(language, 'common.appName');
          const html = buildConversationShareHtml({
            selectedMessages: cardMessages,
            allShareableIds,
            colors,
            width: SHARE_CARD_MOBILE_WIDTH,
            brandName,
            conversationTitle,
          });

          const { result: exported } = await exportConversationSharePngWithFallback({
            html,
            width: SHARE_CARD_MOBILE_WIDTH,
            scale: 2,
            onFallback: (reasonCode, fallbackErr) => {
              console.warn('[conversation-share] native snapshot fallback to svg:', reasonCode, fallbackErr);
            },
            svgFallback: () => {
              const exporter = svgExporterRef.current;
              if (!exporter) {
                return Promise.reject(new Error('SHARE_EXPORTER_UNAVAILABLE'));
              }
              return exporter.exportPng({
                selectedMessages: cardMessages,
                allShareableIds,
                colors,
                width: SHARE_CARD_MOBILE_WIDTH,
                brandName,
                conversationTitle,
                scale: 2,
              });
            },
          });
          if (!isCurrent()) return;
          const fileUri = await writeConversationSharePngTemp(exported.base64, 'tidehand-chat');
          if (!isCurrent()) return;
          const shareRes = await shareFileSafely(fileUri, {
            mimeType: 'image/png',
            UTI: 'public.png',
            dialogTitle: conversationTitle ?? tMobile(language, 'common.share.longImage'),
          });
          if (!shareRes.ok) {
            if (shareRes.reason === 'busy') return;
            throw shareRes.error ?? new Error(shareRes.reason);
          }
          if (!isCurrent()) return;
          setSelectMode(false);
          setSelectedIds([]);
        } catch (err) {
          if (!isCurrent()) return;
          const code = normalizeShareExportErrorCode(err);
          if (code === 'SHARE_EXPORT_CANCELLED' || code === 'SHARE_EXPORT_UNMOUNTED') {
            return;
          }
          console.warn('[conversation-share] mobile export failed:', code || 'UNKNOWN', err);
          if (code === 'SHARE_CONTENT_TOO_LARGE') {
            onNotice(tMobile(language, 'common.share.tooLarge'));
          } else {
            onNotice(tMobile(language, 'common.share.failed'));
          }
        } finally {
          if (isCurrent()) {
            setBusy(false);
          }
        }
      })();
    },
    [allShareableIds, busy, conversationTitle, language, messages, onNotice, onResolveImageUri, selectedIds, theme],
  );

  const shareSelection = useMemo<MobileShareSelectionState>(
    () => ({
      active: selectMode,
      selectedIds: selectedIdSet,
      onToggle: toggleMessage,
    }),
    [selectMode, selectedIdSet, toggleMessage],
  );

  const choiceVisible = Boolean(choiceTarget);
  const selectedCount = selectedIds.length;

  return useMemo<MobileConversationShareController>(
    () => ({
      choiceVisible,
      selectMode,
      selectedCount,
      allSelected,
      busy,
      shareSelection,
      svgExporterRef,
      openShareChoice,
      closeChoice,
      handleChoiceDismiss,
      handleShareText,
      handleChooseLongImage,
      cancelSelection,
      toggleSelectAll,
      generateAndShareImage,
    }),
    [
      allSelected,
      busy,
      cancelSelection,
      choiceVisible,
      closeChoice,
      generateAndShareImage,
      handleChoiceDismiss,
      handleChooseLongImage,
      handleShareText,
      openShareChoice,
      selectMode,
      selectedCount,
      shareSelection,
      toggleSelectAll,
    ],
  );
}

/**
 * Convenience wrapper wiring group transcript projection and message share entrypoint
 * so the Group Chat route screen stays concise and cohesive.
 */
export function useMobileGroupConversationShare(options: {
  messages: readonly MobileGroupMessage[];
  groupId?: string;
  groupName?: string;
  sessionTitle?: string;
  sessionId?: string;
  language: MobileLanguage;
  onNotice: (text: string) => void;
}) {
  const { messages, groupId, groupName, sessionTitle, sessionId, language, onNotice } = options;
  const sessionA2uiBlocks = useMemo(() => collectA2uiBlocksFromMessages(messages), [messages]);
  const shareableMessages = useMemo(
    () =>
      projectMobileGroupShareMessages(messages, {
        userLabel: tMobile(language, 'common.turnNav.you'),
        groupName,
        language,
      }),
    [groupName, language, messages],
  );
  const controller = useMobileConversationShare({
    messages: shareableMessages,
    conversationTitle: sessionTitle ?? groupName,
    language,
    resetKey: `${groupId ?? ''}:${sessionId ?? ''}`,
    onNotice,
  });
  const cardDisplayOpts = useMemo(
    () => ({ ...createCardActionDisplayOptions(language), surfaceBlocks: sessionA2uiBlocks }),
    [language, sessionA2uiBlocks],
  );
  const handleShareMessage = useCallback(
    (targetMsg: MobileGroupMessage) => {
      const text =
        targetMsg.sender.kind === 'user'
          ? resolveUserMessagePlainDisplayText(targetMsg, cardDisplayOpts)
          : targetMsg.text;
      controller.openShareChoice({
        id: targetMsg.id,
        text,
        shareTitle: targetMsg.sender.displayName,
      });
    },
    [cardDisplayOpts, controller],
  );
  return { controller, handleShareMessage };
}
