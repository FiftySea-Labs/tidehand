import React, { useCallback, useMemo } from 'react';
import { RefreshControl, StyleSheet, View, type NativeScrollEvent, type NativeSyntheticEvent } from 'react-native';
import { LegendList, type LegendListRef } from '@legendapp/list';
import type { A2uiSurfaceLookupBlock } from '@tidehand/remote-protocol';
import type { useRemoteActions } from '../../context/RemoteAppContext';
import type { MobileChatAttachment } from '../../features/bots/botChatStore';
import { estimateMobileMessageHeight } from '../../features/bots/initialScrollBottom';
import { resolveMobileChatTopScrimHeight } from '../../features/bots/mobileChatChromeLayers';
import type { MobileShareSelectionState } from '../../features/bots/mobileConversationShareModel';
import type { MobileChatNavController } from '../../features/bots/useMobileChatNavigation';
import type { MobileGroupMessage } from '../../features/groups/groupChatStore';
import type { MobileLanguage } from '../../i18n';
import { useAdaptiveLayout } from '../ResponsiveLayout';
import { GroupChatMessageRow } from './GroupChatMessageRow';
import { GroupLiveStreamFooter } from './GroupLiveStreamFooter';
import { MobileUnreadDivider } from '../MobileUnreadDivider';

type GroupListActions = ReturnType<typeof useRemoteActions>;

const groupMessageKeyExtractor = (item: MobileGroupMessage) => item.id;
const groupMessageItemType = (item: MobileGroupMessage) => (item.failedRun ? 'failed' : item.sender.kind);
const estimateGroupMessageItemSize = (_index: number, item: MobileGroupMessage) => estimateMobileMessageHeight(item);

export interface GroupChatMessageListProps {
  listRef: React.RefObject<LegendListRef | null>;
  listInstanceKey: string;
  groupChatId: string;
  groupSessionId: string | undefined;
  displayMessages: readonly MobileGroupMessage[];
  messages: readonly MobileGroupMessage[];
  initialScrollIndex?: number;
  maintainScrollAtEnd?: boolean;
  unreadDividerMessageId?: string;
  sessionA2uiBlocks: readonly A2uiSurfaceLookupBlock[];
  language: MobileLanguage;
  writable: boolean;
  allowDownloadAttach: boolean;
  topChromeHeight: number;
  bottomComposerClearance: number;
  hasLiveRun: boolean;
  refreshing: boolean;
  onRefresh: () => void;
  shareSelection: MobileShareSelectionState;
  chatNav: MobileChatNavController;
  emptyStateSlot?: React.ReactNode;
  onScroll: (e: NativeSyntheticEvent<NativeScrollEvent>) => void;
  onScrollBeginDrag: () => void;
  onContentSizeChange: (width: number, height: number) => void;
  onCopied: () => void;
  onShareMessage: (msg: MobileGroupMessage) => void;
  onShareError: () => void;
  onQuoteReply: (msg: MobileGroupMessage) => void;
  onQuoteSelection: (msg: MobileGroupMessage, excerpt: string) => void;
  onSelectText: (msg: MobileGroupMessage) => void;
  onRetryBotReply: (runId: string) => void;
  onDismissFailedRun?: (botId: string | undefined, runId: string) => void;
  onInspectFailedRun?: (runId: string) => void;
  retryingFailedRunId?: string | null;
  onCancelMemberRun: GroupListActions['cancelGroupMemberRun'];
  onDownloadAttachment: GroupListActions['downloadAttachment'];
  onResolveImageUri: (att: MobileChatAttachment) => Promise<string | undefined>;
  onOpenAttachment: (
    att: MobileChatAttachment,
    resolvedUri?: string,
    siblingImages?: readonly MobileChatAttachment[],
  ) => void;
  onReadAloudUnavailable: () => void;
  onSubmitA2ui: GroupListActions['submitA2uiAction'];
  onOpenPdfCitation?: (cite: { fileName?: string; page: number; endPage?: number }) => void;
  onOpenLocalPath?: (path: string, senderBotId?: string) => Promise<boolean> | boolean;
  onRespondAttention: GroupListActions['respondAttention'];
  onLoadFullPayload: GroupListActions['getAttentionFullPayload'];
  onCancelAttentionRequest?: GroupListActions['cancelAttentionRequest'];
  onRespondSwitchOffer: GroupListActions['respondSwitchOffer'];
}

/**
 * Memoized virtualized Group Chat stream backed by `@legendapp/list` v2.
 * Decoupled from composer `draft` state so typing never re-renders `<LegendList>`,
 * its `RefreshControl`, or historical message rows.
 */
export const GroupChatMessageList = React.memo(function GroupChatMessageList(props: GroupChatMessageListProps) {
  const adaptive = useAdaptiveLayout();
  const drawDistance = Math.max(480, Math.round(adaptive.height * 1.2));
  const {
    listRef,
    listInstanceKey,
    groupChatId,
    groupSessionId,
    displayMessages,
    messages,
    initialScrollIndex,
    maintainScrollAtEnd,
    unreadDividerMessageId,
    sessionA2uiBlocks,
    language,
    writable,
    allowDownloadAttach,
    topChromeHeight,
    bottomComposerClearance,
    hasLiveRun,
    refreshing,
    onRefresh,
    shareSelection,
    chatNav,
    emptyStateSlot,
    onScroll,
    onScrollBeginDrag,
    onContentSizeChange,
    onCopied,
    onShareMessage,
    onShareError,
    onQuoteReply,
    onQuoteSelection,
    onSelectText,
    onRetryBotReply,
    onDismissFailedRun,
    onInspectFailedRun,
    retryingFailedRunId,
    onCancelMemberRun,
    onDownloadAttachment,
    onResolveImageUri,
    onOpenAttachment,
    onReadAloudUnavailable,
    onSubmitA2ui,
    onOpenPdfCitation,
    onOpenLocalPath,
    onRespondAttention,
    onLoadFullPayload,
    onCancelAttentionRequest,
    onRespondSwitchOffer,
  } = props;

  const centeredColumnStyle = useMemo(
    () => ({
      width: '100%' as const,
      maxWidth: adaptive.isWide ? adaptive.readingMaxWidth : undefined,
      alignSelf: 'center' as const,
    }),
    [adaptive.isWide, adaptive.readingMaxWidth],
  );

  const renderMessage = useCallback(
    ({ item: msg }: { item: MobileGroupMessage }) => {
      const trackOutline =
        !msg.streaming && msg.sender.kind === 'bot' && chatNav.getOutlineForMessage(msg.id).length >= 2;
      return (
        <View
          style={centeredColumnStyle}
          onLayout={!msg.streaming ? (e) => chatNav.onRowLayout(msg.id, e.nativeEvent.layout.height) : undefined}
        >
          {unreadDividerMessageId === msg.id ? <MobileUnreadDivider language={language} /> : null}
          <GroupChatMessageRow
            msg={msg}
            groupChatId={groupChatId}
            groupSessionId={groupSessionId}
            language={language}
            writable={writable}
            allowDownloadAttach={allowDownloadAttach}
            onCopied={onCopied}
            onShareMessage={onShareMessage}
            onShareError={onShareError}
            shareSelection={shareSelection}
            onQuoteReply={onQuoteReply}
            onQuoteSelection={onQuoteSelection}
            onSelectText={onSelectText}
            onRetryBotReply={onRetryBotReply}
            onDismissFailedRun={onDismissFailedRun}
            onInspectFailedRun={onInspectFailedRun}
            retryingFailedRunId={retryingFailedRunId}
            onCancelMemberRun={onCancelMemberRun}
            onDownloadAttachment={onDownloadAttachment}
            onResolveImageUri={onResolveImageUri}
            onOpenAttachment={onOpenAttachment}
            onReadAloudUnavailable={onReadAloudUnavailable}
            onSubmitA2ui={onSubmitA2ui}
            trackOutline={trackOutline}
            onContentTopLayout={chatNav.onContentTopLayout}
            onHeadingLayout={chatNav.onHeadingLayout}
            onFoldChange={chatNav.onMessageFoldChange}
            onOpenPdfCitation={onOpenPdfCitation}
            onOpenLocalPath={onOpenLocalPath}
            sessionA2uiBlocks={sessionA2uiBlocks}
          />
        </View>
      );
    },
    [
      allowDownloadAttach,
      centeredColumnStyle,
      chatNav,
      groupChatId,
      groupSessionId,
      language,
      onCancelMemberRun,
      onCopied,
      onDownloadAttachment,
      onOpenAttachment,
      onOpenLocalPath,
      onOpenPdfCitation,
      onQuoteReply,
      onQuoteSelection,
      onReadAloudUnavailable,
      onResolveImageUri,
      onRetryBotReply,
      onDismissFailedRun,
      onInspectFailedRun,
      retryingFailedRunId,
      onSelectText,
      onShareError,
      onShareMessage,
      onSubmitA2ui,
      sessionA2uiBlocks,
      shareSelection,
      unreadDividerMessageId,
      writable,
    ],
  );

  const isShowingEmptySlot = Boolean(emptyStateSlot && displayMessages.length === 0 && !hasLiveRun);

  const listContentContainerStyle = useMemo(
    () => ({
      paddingTop: topChromeHeight + 12,
      paddingBottom: bottomComposerClearance,
      paddingHorizontal: adaptive.horizontalPadding,
      ...(isShowingEmptySlot ? { flexGrow: 1, justifyContent: 'center' as const } : {}),
    }),
    [adaptive.horizontalPadding, bottomComposerClearance, isShowingEmptySlot, topChromeHeight],
  );

  const refreshControl = useMemo(
    () => (
      <RefreshControl
        refreshing={refreshing}
        onRefresh={onRefresh}
        progressViewOffset={resolveMobileChatTopScrimHeight(topChromeHeight)}
      />
    ),
    [onRefresh, refreshing, topChromeHeight],
  );

  const listEmpty = useMemo(() => {
    if (!emptyStateSlot || hasLiveRun) return undefined;
    return <View style={centeredColumnStyle}>{emptyStateSlot}</View>;
  }, [centeredColumnStyle, emptyStateSlot, hasLiveRun]);

  const listFooter = useMemo(
    () => (
      <View style={centeredColumnStyle}>
        <GroupLiveStreamFooter
          groupChatId={groupChatId}
          sessionId={groupSessionId}
          messages={messages}
          language={language}
          readOnly={!writable}
          onRespondAttention={onRespondAttention}
          onLoadFullPayload={onLoadFullPayload}
          onCancelAttentionRequest={onCancelAttentionRequest}
          onRespondSwitchOffer={onRespondSwitchOffer}
        />
      </View>
    ),
    [
      centeredColumnStyle,
      groupChatId,
      groupSessionId,
      language,
      messages,
      onCancelAttentionRequest,
      onLoadFullPayload,
      onRespondAttention,
      onRespondSwitchOffer,
      writable,
    ],
  );

  return (
    <LegendList
      key={listInstanceKey}
      ref={listRef}
      data={displayMessages as MobileGroupMessage[]}
      extraData={shareSelection}
      keyExtractor={groupMessageKeyExtractor}
      getItemType={groupMessageItemType}
      renderItem={renderMessage}
      recycleItems={false}
      estimatedItemSize={96}
      getEstimatedItemSize={estimateGroupMessageItemSize}
      initialScrollIndex={
        initialScrollIndex !== undefined
          ? initialScrollIndex
          : displayMessages.length > 0
            ? displayMessages.length - 1
            : undefined
      }
      drawDistance={drawDistance}
      maintainScrollAtEnd={maintainScrollAtEnd ?? true}
      maintainScrollAtEndThreshold={0.2}
      maintainVisibleContentPosition
      onScroll={onScroll}
      onScrollBeginDrag={onScrollBeginDrag}
      onContentSizeChange={onContentSizeChange}
      scrollEventThrottle={32}
      keyboardDismissMode="interactive"
      keyboardShouldPersistTaps="handled"
      refreshControl={refreshControl}
      style={styles.stream}
      contentContainerStyle={listContentContainerStyle}
      ListEmptyComponent={listEmpty}
      ListFooterComponent={listFooter}
    />
  );
});

const styles = StyleSheet.create({
  stream: { flex: 1 },
});
