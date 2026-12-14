import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Keyboard, Platform, Share } from 'react-native';
import * as FileSystem from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import { buildConversationShareHtml, type ShareCardAttachment, type ShareCardMessage } from '@tidehand/composer-kit';
import { isImageAttachment } from '../../components/ChatAttachmentGallery';
import {
  writeConversationSharePngTemp,
  type ConversationShareWebViewHandle,
} from '../../components/bot-chat/ConversationShareWebView';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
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
import type { MobileGroupMessage } from '../groups/groupChatStore';

const MAX_EMBEDDED_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_EMBEDDED_IMAGE_BYTES = 8 * 1024 * 1024;
const SHARE_CARD_MOBILE_WIDTH = 390;

export interface UseMobileConversationShareOptions {
  messages: readonly MobileShareableMessage[];
  conversationTitle?: string;
  language: MobileLanguage;
  /** Session or thread key; changing it resets active multi-select mode. */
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
  webViewRef: React.RefObject<ConversationShareWebViewHandle | null>;
  openShareChoice: (target: MobileShareChoiceTarget) => void;
  closeChoice: () => void;
  handleShareText: () => void;
  handleChooseLongImage: () => void;
  cancelSelection: () => void;
  toggleSelectAll: () => void;
  generateAndShareImage: (resolveImageUriOverride?: (att: MobileChatAttachment) => Promise<string | undefined>) => void;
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
      return { kind: 'image', name: att.name, dataUri: uri };
    }
    const info = await FileSystem.getInfoAsync(uri);
    if (!info.exists || ('size' in info && typeof info.size === 'number' && info.size > MAX_EMBEDDED_IMAGE_BYTES)) {
      return { kind: 'file', name: att.name };
    }
    const size = 'size' in info && typeof info.size === 'number' ? info.size : 0;
    if (size > budget.remainingBytes) {
      return { kind: 'file', name: att.name };
    }
    const base64 = await FileSystem.readAsStringAsync(uri, {
      encoding: FileSystem.EncodingType.Base64,
    });
    budget.remainingBytes -= Math.max(size, Math.floor((base64.length * 3) / 4));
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
  const webViewRef = useRef<ConversationShareWebViewHandle | null>(null);
  const shareTextTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setChoiceTarget(null);
    setSelectMode(false);
    setSelectedIds([]);
    setBusy(false);
  }, [resetKey]);

  useEffect(() => {
    return () => {
      if (shareTextTimerRef.current) {
        clearTimeout(shareTextTimerRef.current);
        shareTextTimerRef.current = null;
      }
    };
  }, []);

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

  const handleShareText = useCallback(() => {
    const target = choiceTarget;
    if (!target) return;
    const clean = formatMobileMessageShareText(target.text);
    if (!clean) return;
    const runShare = () => {
      void Share.share(target.shareTitle ? { message: clean, title: target.shareTitle } : { message: clean }).catch(
        () => {
          onNotice(tMobile(language, 'mobile.workspace.couldNotOpenShareSheet'));
        },
      );
    };
    // Defer slightly on iOS so UIKit finishes dismissing the bottom sheet modal before presenting UIActivityViewController.
    if (Platform.OS === 'ios') {
      if (shareTextTimerRef.current) clearTimeout(shareTextTimerRef.current);
      shareTextTimerRef.current = setTimeout(() => {
        shareTextTimerRef.current = null;
        runShare();
      }, 280);
    } else {
      runShare();
    }
  }, [choiceTarget, language, onNotice]);

  const handleChooseLongImage = useCallback(() => {
    const target = choiceTarget;
    if (!target) return;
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
    if (busy) return;
    setSelectMode(false);
    setSelectedIds([]);
  }, [busy]);

  const generateAndShareImage = useCallback(
    (resolveImageUriOverride?: (att: MobileChatAttachment) => Promise<string | undefined>) => {
      if (busy || selectedIds.length === 0) return;
      const idSet = new Set(selectedIds);
      const chosen = messages.filter((m) => idSet.has(m.id));
      if (chosen.length === 0) return;
      const resolver = resolveImageUriOverride ?? onResolveImageUri;

      setBusy(true);
      void (async () => {
        try {
          const available = await Sharing.isAvailableAsync().catch(() => false);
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

          const html = buildConversationShareHtml({
            selectedMessages: cardMessages,
            allShareableIds,
            colors: mapMobileThemeToShareColors(theme),
            width: SHARE_CARD_MOBILE_WIDTH,
            brandName: tMobile(language, 'common.appName'),
            conversationTitle,
          });

          const exporter = webViewRef.current;
          if (!exporter) {
            throw new Error('SHARE_EXPORTER_UNAVAILABLE');
          }
          const exported = await exporter.exportPng(html, 2);
          const fileUri = await writeConversationSharePngTemp(exported.base64, 'tidehand-chat');
          await Sharing.shareAsync(fileUri, {
            mimeType: 'image/png',
            UTI: 'public.png',
            dialogTitle: conversationTitle ?? tMobile(language, 'common.share.longImage'),
          });
          setSelectMode(false);
          setSelectedIds([]);
        } catch (err) {
          const code = err instanceof Error ? err.message : '';
          if (code === 'SHARE_CONTENT_TOO_LARGE') {
            onNotice(tMobile(language, 'common.share.tooLarge'));
          } else if (code !== 'SHARE_EXPORT_UNMOUNTED') {
            onNotice(tMobile(language, 'common.share.failed'));
          }
        } finally {
          setBusy(false);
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

  return {
    choiceVisible: Boolean(choiceTarget),
    selectMode,
    selectedCount: selectedIds.length,
    allSelected,
    busy,
    shareSelection,
    webViewRef,
    openShareChoice,
    closeChoice,
    handleShareText,
    handleChooseLongImage,
    cancelSelection,
    toggleSelectAll,
    generateAndShareImage,
  };
}

/**
 * Convenience wrapper wiring group transcript projection and message share entrypoint
 * so the Group Chat route screen stays concise and cohesive.
 */
export function useMobileGroupConversationShare(options: {
  messages: readonly MobileGroupMessage[];
  groupName?: string;
  sessionTitle?: string;
  sessionId?: string;
  language: MobileLanguage;
  onNotice: (text: string) => void;
}) {
  const { messages, groupName, sessionTitle, sessionId, language, onNotice } = options;
  const shareableMessages = useMemo(
    () =>
      projectMobileGroupShareMessages(messages, {
        userLabel: tMobile(language, 'common.turnNav.you'),
        groupName,
      }),
    [groupName, language, messages],
  );
  const controller = useMobileConversationShare({
    messages: shareableMessages,
    conversationTitle: sessionTitle ?? groupName,
    language,
    resetKey: sessionId,
    onNotice,
  });
  const handleShareMessage = useCallback(
    (targetMsg: MobileGroupMessage) => {
      controller.openShareChoice({
        id: targetMsg.id,
        text: targetMsg.text,
        shareTitle: targetMsg.sender.displayName,
      });
    },
    [controller],
  );
  return { controller, handleShareMessage };
}
