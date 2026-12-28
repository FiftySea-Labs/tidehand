import type React from 'react';
import type { NativeScrollEvent, NativeSyntheticEvent } from 'react-native';
import type { LegendListRef } from '@legendapp/list';
import type { MemoryReadReceipt, MessageTriggerMeta } from '@tidehand/remote-protocol';
import type { MobileExecutorInspectorTarget } from '../../components/AppliedActionList';
import type { MobileResolvedLocalImage } from '../../components/rich-content/MobileMarkdownImage';
import type { MobileLanguage } from '../../i18n';
import type { A2uiSurfaceActionInput, MobileAttentionItem } from '../attention/attentionStore';
import type { MobileArtifactRecord, MobileTurnChangeSetSummary } from '../files/diffAndFilesStore';
import type { MobileChatAttachment, MobileChatMessage, MobileFailedRunSummary } from './botChatStore';
import type { MobileControlActionRecord } from './controlAndInsightsStore';
import type { MobileShareSelectionState } from './mobileConversationShareModel';
import type { MobileStreamingMode } from './modelSelection';
import type { MobileChatNavController } from './useMobileChatNavigation';

export interface BotChatMessageListProps {
  listRef: React.RefObject<LegendListRef | null>;
  listInstanceKey?: string;
  botId: string;
  botName?: string;
  sessionId: string | undefined;
  messages: readonly MobileChatMessage[];
  initialScrollIndex?: number;
  maintainScrollAtEnd?: boolean;
  unreadDividerMessageId?: string;
  hasMore: boolean;
  loadingOlder: boolean;
  starterPrompts: readonly string[] | undefined;
  language: MobileLanguage;
  streamingMode?: MobileStreamingMode;
  ownerAccess: boolean;
  canChat: boolean;
  canCreateSession: boolean;
  allowManageV1: boolean;
  isStreaming: boolean;
  allowDownloadAttach: boolean;
  allowEditSchedule?: boolean;
  topPadding: number;
  bottomPadding: number;
  artifactsByRun: Record<string, MobileArtifactRecord[]>;
  artifactDownloadProgress: { artifactId: string; percent: number } | null;
  changesByMessageId: Map<string, MobileTurnChangeSetSummary[]>;
  actionsByRunId: Map<string, MobileControlActionRecord[]>;
  inlineAttentions: readonly MobileAttentionItem[];
  inlineAttentionOmitThroughRunIds?: ReadonlySet<string> | readonly string[];
  onScroll: (ev: NativeSyntheticEvent<NativeScrollEvent>) => void;
  onScrollBeginDrag?: () => void;
  onContentSizeChange?: (width: number, height: number) => void;
  onLoadOlder: () => void;
  onPickStarterPrompt: (prompt: string) => void;
  onQuoteMessage: (msg: MobileChatMessage) => void;
  onQuoteSelection?: (msg: MobileChatMessage, selectedText: string) => void;
  onSideQuestionSelection?: (msg: MobileChatMessage, selectedText: string) => void;
  onEditMessage: (msg: MobileChatMessage) => void;
  onRegenerateMessage: (msg: MobileChatMessage) => void;
  onOpenMessageMore: (msg: MobileChatMessage) => void;
  onShareMessage?: (msg: MobileChatMessage) => void;
  shareSelection?: MobileShareSelectionState;
  onResolveImageUri: (att: MobileChatAttachment) => Promise<string | undefined>;
  onResolveLocalImage?: (path: string) => Promise<MobileResolvedLocalImage | null>;
  onOpenAttachment: (
    att: MobileChatAttachment,
    resolvedUri?: string,
    siblingImages?: readonly MobileChatAttachment[],
  ) => void;
  onDownloadAttachment: (
    attachmentId: string,
    owner?: { kind: 'bot' | 'flow'; id: string },
  ) => Promise<{ name: string; mimeType: string; bytes: Uint8Array; sha256: string; localUri?: string }>;
  onSubmitA2ui: (input: A2uiSurfaceActionInput) => Promise<void>;
  onProactiveFeedbackAction?: (input: {
    blockId: string;
    messageId?: string;
    action: 'act' | 'dismiss' | 'throttle' | 'pause';
    actionId?: string;
    prompt?: string;
  }) => Promise<void>;
  onPreviewArtifact: (runId: string, artifact: MobileArtifactRecord) => void;
  onOpenDiff: (changeSetId: string) => void;
  onUndoControlAction: (actionId: string) => Promise<void>;
  onOpenMemoryReads?: (reads: readonly MemoryReadReceipt[]) => void;
  onInspectMemory?: (botId: string, memoryId: string) => void;
  onOpenExecutorInspector?: (target: MobileExecutorInspectorTarget) => void;
  onRetryOutboxMessage?: (entryId: string) => void;
  onCancelOutboxMessage?: (entryId: string) => void;
  onRespondAttention: (
    attentionId: string,
    decision: 'allow' | 'deny',
    options?: { answer?: string; confirmedHighRisk?: boolean; rememberForRun?: boolean; rememberForSession?: boolean },
  ) => Promise<void>;
  onUpgradeTrusted?: (attentionId: string, targetBotId?: string) => Promise<void>;
  onLoadAttentionFullPayload?: (attentionId: string) => Promise<{
    attentionId: string;
    rawArguments: string;
    fullByteLength: number;
    truncated: boolean;
    capped?: boolean;
  } | null>;
  onCancelAttentionRequest?: (
    attentionId: string,
  ) => Promise<{ cancelled: boolean; status: 'cancelled' | 'already_settled'; errorCode?: string } | undefined>;
  onRespondSwitchOffer: (params: { runId: string; accept: boolean; candidateIndex?: number }) => Promise<void>;
  onUpdateQueuedMessage: (sessionId: string, runId: string, text: string) => Promise<void>;
  onPromoteQueuedToSteer: (
    sessionId: string,
    runId: string,
  ) => Promise<
    | {
        delivery: 'steered' | 'queued';
        runId?: string;
        messageId?: string;
        reason?: string;
      }
    | undefined
  >;
  onSplitQueuedToNewSession?: (runId: string) => Promise<void>;
  onResumePausedQueue?: (sessionId: string, runId: string) => Promise<void>;
  onPauseQueuedRun?: (sessionId: string, runId: string) => Promise<void>;
  onMergeQueuedRuns?: (sessionId: string, runIds: string[]) => Promise<void>;
  onReorderQueuedMessages: (sessionId: string, runIds: string[]) => Promise<void>;
  onCancelRun: (runId: string) => Promise<void>;
  onOpenPdfCitation?: (cite: { fileName?: string; page: number; endPage?: number }) => void;
  onOpenLocalPath?: (path: string) => Promise<boolean> | boolean;
  retryingFailedRunId?: string | null;
  hasSessionModelOverride?: boolean;
  onResetModelAndRetryFailedRun?: (failedRun: MobileFailedRunSummary) => void;
  onRetryFailedRun?: (failedRun: MobileFailedRunSummary) => void;
  onEditFailedUserMessage?: (msg: MobileChatMessage) => void;
  onOpenSchedule?: (scheduleId: string) => void;
  onInspectFailedRun?: (runId: string) => void;
  onDismissFailedRun?: (runId: string) => void;
  onOpenTriggerDetail?: (info: { trigger: MessageTriggerMeta; runId?: string }) => void;
  onNotice: (text: string) => void;
  navController?: MobileChatNavController;
  emptyStateSlot?: React.ReactNode;
}
