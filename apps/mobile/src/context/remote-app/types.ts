import type { EntityAvatarConfig } from '@tidehand/avatar-kit';
import type { MentionCandidate, StructuredContextRef } from '@tidehand/composer-kit';
import type {
  BotEventWaitPublic,
  BotNotificationLevel,
  ConnectionState,
  EffectiveAclView,
  FlowGraphOp,
  InboundWebhookSummary,
  InboxBatchActionResponse,
  InboxBatchActionType,
  InboxBatchTarget,
  InboxDismissResponse,
  InboxMarkAllReadResponse,
  InboxUndoResponse,
  MessageCardActionMeta,
  MobileLocationSnapshot,
  PairUriPayload,
  ProactiveConfigPublic,
  QuietHoursConfig,
  RelayEnvironment,
  RemoteHostUpdateInstallRequest,
  RemoteHostUpdateInstallResult,
  RemoteHostUpdateState,
  RemoteSettingsOverviewSnapshot,
  UnifiedInboxSnapshot,
  WebhookDeliveryLogPublic,
  WebhookRelayStatusSummary,
} from '@tidehand/remote-protocol';
import type { A2uiSurfaceActionInput, MobileAttentionItem } from '../../features/attention/attentionStore';
import type { MobileProjectFileUploadParams, MobileProjectFileUploadResult } from '../../features/media/transferClient';
import type {
  MobileHostDirEntry,
  MobileHostDirListResult,
  MobileProjectSharingMember,
  MobileProjectTemplateItem,
} from '../../features/projects/projectV3Client';
import type {
  MobileProjectMemoryFileSummary,
  MobileProjectMemoryProposal,
  MobileProjectPropertiesSummary,
} from '../../features/projects/projectGovernanceClient';
import type {
  MobileProjectAiInlineEditResult,
  MobileProjectAnalyzeImageResult,
  MobileProjectPdfInfoResult,
  MobileProjectRichPreviewResult,
  MobileProjectThumbResult,
  MobileProjectTranscribeAudioResult,
} from '../../features/projects/projectMediaClient';
import type {
  MobileProjectBacklinkEntry,
  MobileProjectChangeDetail,
  MobileProjectChangeSummary,
  MobileProjectConversationSummary,
  MobileProjectDetail,
  MobileProjectDirResponse,
  MobileProjectFileReadResult,
  MobileProjectFrontmatterValue,
  MobileProjectSchedulesSummary,
  MobileProjectSearchResult,
  MobileProjectSummary,
} from '../../features/projects/projectClient';
import type {
  MobileActiveRunStream,
  MobileAsyncBotTask,
  MobileBotSummary,
  MobileChatAttachment,
  MobileChatMessage,
  MobileConversationItem,
  MobileModelCatalog,
} from '../../features/bots/botChatStore';
import type {
  MobileChannelSummary,
  MobileControlActionRecord,
  MobileExecutorSkillsPayload,
  MobileFlowTemplate,
  MobileFollowUpRecord,
  MobileGlobalSearchHit,
  MobileMcpOptOut,
  MobileMcpServerSummary,
  MobileMemoryBudget,
  MobileMemoryCandidate,
  MobileMemoryItem,
  MobileMemoryReviewSettings,
  MobileMemoryReviewWriteMode,
  MobileMemoryUndoPreview,
  MobileMemoryUndoResult,
  MobileRewindCommitResult,
  MobileRewindPreview,
  MobileRunInspectDetail,
  MobileSessionContextSnapshot,
  MobileSideQuestionResult,
  MobileSkillDetail,
  MobileSkillSummary,
  MobileUsageBreakdownRow,
  MobileUsageQuotasRequest,
  MobileUsageQuotasResult,
  MobileUsageSummary,
  MobileWorkspaceTreeEntry,
} from '../../features/bots/controlAndInsightsStore';
import type {
  MobileArtifactRecord,
  MobileTurnChangeSetDetail,
  MobileTurnChangeSetSummary,
  MobileWorkspaceFileEntry,
} from '../../features/files/diffAndFilesStore';
import type { MobileFlowRetrospectiveListResponse } from '../../features/flows/flowRetrospective';
import type {
  MobileFlowGroup,
  MobileFlowInputField,
  MobileFlowRunRecord,
  MobileFlowSummary,
  MobileScheduleOccurrence,
  MobileScheduleSummary,
} from '../../features/flows/flowStore';
import type {
  MobileBotGroup,
  MobileGroupChat,
  MobileGroupMessage,
  MobileGroupRound,
  MobileGroupSession,
  MobileSidebarItemRef,
  MobileSidebarPrefs,
} from '../../features/groups/groupChatStore';
import type { HostPoolEntryState } from '../../features/hosts/hostPool';
import type {
  MobileLibraryItem,
  MobileLibraryListParams,
  MobileLibraryListResponse,
  MobileLibraryPreviewPayload,
  MobileLibraryStageToTargetResult,
} from '../../features/library/libraryClient';
import type { NonGmsKeepaliveMode } from '../../features/notifications/nonGmsKeepalive';
import type { PushRegistrationStatus } from '../../features/notifications/pushRegistration';
import type {
  MobileBotTemplate,
  MobileDeviceOAuthStatus,
  MobileModelReadinessSummary,
  MobileOnboardingBlueprint,
  MobileOnboardingCommitResult,
  MobileOnboardingTemplateCatalog,
} from '../../features/onboarding/onboardingTypes';
import type { MobileRelayProbeResult } from '../../features/testing/testEnvironment';
import type {
  MobileRunChildRecord,
  MobileRunDetail,
  MobileRunEventRecord,
  MobileRunListParams,
  MobileRunSummary,
} from '../../features/runs/runHistoryStore';
import type { MobileLanguage } from '../../i18n';
import type { PairedHostCredential } from '../../transport/secureStore';

export type RunTarget =
  | { kind: 'bot'; botId: string; sessionId: string }
  | { kind: 'flow'; flowId: string }
  | { kind: 'group'; groupChatId: string; groupSessionId: string; botId?: string; roundId?: string };

export interface MobileActiveGroupRunEntry {
  stream: MobileActiveRunStream;
  botId?: string;
  roundId?: string;
}

export interface QueuedSessionRun {
  runId: string;
  text: string;
  restorePaused?: boolean;
}

export interface PairingProgressState {
  phase:
    | 'idle'
    | 'resolving'
    | 'submitting'
    | 'handshaking'
    | 'awaiting_approval'
    | 'connecting'
    | 'connected'
    | 'error';
  method?: 'qr' | 'manual' | 'short_code';
  verifyCode?: string;
  hostHint?: string;
  errorCode?: string;
  expiresAt?: number;
}

export interface HostSummarySnapshot {
  botCount: number;
  flowCount: number;
  activeRunCount: number;
  pendingAttentionCount: number;
  serverTime: number;
  hostVersion?: string;
  hostCommit?: string;
  syncRevision?: number;
  onlineDeviceCount?: number;
  uptimeSec?: number;
  platform?: string;
}

export interface UploadedMobileAttachment {
  id: string;
  name: string;
  mimeType: string;
  bytes: number;
  kind: string;
}

export type CrossHostAttentionItem = MobileAttentionItem & {
  hostId: string;
  hostAlias: string;
};

export interface MobileConnectionSecurityEvent {
  at: number;
  hostId: string;
  route: string;
  event: string;
}

export interface RemoteAppContextValue {
  bootReady: boolean;
  demoMode: boolean;
  language: MobileLanguage;
  setLanguage: (lang: MobileLanguage) => void;
  testEntryEnabled: boolean;
  relayEnv: RelayEnvironment;
  setRelayEnv: (env: RelayEnvironment) => Promise<void>;
  probeRelayEnv: (env?: RelayEnvironment) => Promise<MobileRelayProbeResult>;
  connectionState: ConnectionState;
  pairingState: PairingProgressState;
  activeHost: PairedHostCredential | null;
  hostPoolEntries: HostPoolEntryState[];
  pushStatus: PushRegistrationStatus | null;
  gmsAvailable: boolean;
  nonGmsKeepaliveMode: NonGmsKeepaliveMode;
  setNonGmsKeepaliveMode: (mode: NonGmsKeepaliveMode) => void;
  hostSummary: HostSummarySnapshot | null;
  effectiveAcl: EffectiveAclView | null;
  hostCapabilities: ReadonlySet<string>;
  securityEvents: MobileConnectionSecurityEvent[];
  bots: MobileBotSummary[];
  botGroups: MobileBotGroup[];
  flowGroups: MobileFlowGroup[];
  sidebarPrefs: MobileSidebarPrefs | null;
  groupChats: MobileGroupChat[];
  groupSessionsByChat: Record<string, MobileGroupSession[]>;
  groupMessagesBySession: Record<string, MobileGroupMessage[]>;
  conversationsByBot: Record<string, MobileConversationItem[]>;
  messagesBySession: Record<string, MobileChatMessage[]>;
  hasMoreBySession: Record<string, boolean>;
  activeRuns: Record<string, MobileActiveRunStream>;
  activeRunsBySession: Record<string, MobileActiveRunStream>;
  activeRunsByGroupSession: Record<string, MobileActiveGroupRunEntry[]>;
  activeRunByFlow: Record<string, MobileActiveRunStream>;
  activeBotIds: ReadonlySet<string>;
  queuedBySession: Record<string, QueuedSessionRun[]>;
  flows: MobileFlowSummary[];
  schedules: MobileScheduleSummary[];
  attentions: MobileAttentionItem[];
  allPendingAttentions: CrossHostAttentionItem[];
  pendingAttentionCount: number;
  pairWithPayload: (payload: PairUriPayload, options?: { method?: 'qr' | 'manual' }) => Promise<boolean>;
  pairWithShortCode: (shortCode: string, options?: { customEndpoint?: string }) => Promise<boolean>;
  cancelPairing: () => void;
  enterDemoMode: () => void;
  exitDemoMode: () => void;
  switchHost: (hostId: string) => Promise<void>;
  renameHost: (hostId: string, alias: string) => Promise<void>;
  removeHost: (hostId: string) => Promise<boolean>;
  refreshWorkspace: () => Promise<void>;
  loadBotConversation: (
    botId: string,
    sessionId?: string,
    options?: { loadOlder?: boolean },
  ) => Promise<string | undefined>;
  listBotConversations: (botId: string) => Promise<MobileConversationItem[]>;
  createBotConversation: (
    botId: string,
    title?: string,
    options?: { modelOverride?: Record<string, unknown>; projectId?: string },
  ) => Promise<MobileConversationItem | undefined>;
  renameBotConversation: (botId: string, sessionId: string, title: string) => Promise<void>;
  archiveBotConversation: (botId: string, sessionId: string) => Promise<void>;
  setConversationPinned: (botId: string, sessionId: string, pinned: boolean) => Promise<void>;
  markConversationRead: (botId: string, sessionId: string) => Promise<void>;
  setConversationPlanMode: (botId: string, sessionId: string, enabled: boolean) => Promise<void>;
  setConversationModelOverride: (
    botId: string,
    sessionId: string,
    selection: Record<string, unknown> | null,
  ) => Promise<MobileConversationItem | undefined>;
  exportConversationMarkdown: (
    botId: string,
    sessionId: string,
  ) => Promise<{ fileName: string; markdown: string } | undefined>;
  deleteConversationPreview: (
    botId: string,
    sessionId: string,
  ) => Promise<{ messageCount?: number; runCount?: number; activeRunCount?: number } | undefined>;
  deleteConversation: (botId: string, sessionId: string) => Promise<void>;
  getMentionCatalog: (params: {
    botId?: string;
    groupChatId?: string;
    projectId?: string;
    query?: string;
    fileLimit?: number;
  }) => Promise<{ hasWorkspace: boolean; truncatedFiles: boolean; items: MentionCandidate[] }>;
  searchBotConversations: (
    botId: string,
    query: string,
  ) => Promise<Array<{ sessionId: string; messageId?: string; snippet: string; title?: string }>>;
  sendBotMessage: (
    botId: string,
    sessionId: string,
    text: string,
    attachmentIds?: string[],
    attachmentPreviews?: MobileChatAttachment[],
    location?: MobileLocationSnapshot,
    contextRefs?: StructuredContextRef[],
    cardAction?: MessageCardActionMeta,
  ) => Promise<
    | {
        sessionId?: string;
        rolledOverFromSessionId?: string;
        rolloverReason?: 'daily_idle' | 'context_threshold';
      }
    | undefined
  >;
  retryOutboxMessage: (entryId: string) => Promise<void>;
  cancelOutboxMessage: (entryId: string) => Promise<void>;
  retryBotMessage: (botId: string, sessionId: string, messageId?: string, runId?: string) => Promise<void>;
  editAndResendBotMessage: (
    botId: string,
    sessionId: string,
    messageId: string,
    text: string,
    options?: { allowEmpty?: boolean },
  ) => Promise<void>;
  steerOrQueueBotMessage: (
    botId: string,
    sessionId: string,
    runId: string | undefined,
    text: string,
  ) => Promise<{
    delivery: 'steered' | 'queued' | 'queued_offline' | 'answered_input';
    runId?: string;
    outboxEntryId?: string;
    resolvedAttentionId?: string;
  }>;
  updateQueuedMessage: (sessionId: string, runId: string, text: string) => Promise<void>;
  reorderQueuedMessages: (botId: string, sessionId: string, runIds: string[]) => Promise<void>;
  promoteQueuedToSteer: (sessionId: string, runId: string) => Promise<void>;
  resumePausedQueue: (sessionId: string, runId: string) => Promise<void>;
  cancelRun: (runId: string) => Promise<void>;
  toggleSidebarPin: (kind: 'bot' | 'group' | 'flow', id: string) => Promise<void>;
  assignBotGroup: (ref: { kind: 'bot' | 'group'; id: string }, groupId: string | null) => Promise<void>;
  createBotGroup: (
    name: string,
    initialMembers?: Array<{ kind: 'bot' | 'group'; id: string }>,
  ) => Promise<MobileBotGroup | undefined>;
  renameBotGroup: (id: string, name: string, expectedVersion: number) => Promise<void>;
  reorderBotGroups: (orderedIds: string[]) => Promise<void>;
  deleteBotGroup: (id: string, expectedVersion: number) => Promise<void>;
  assignFlowGroup: (flowId: string, groupId: string | null) => Promise<void>;
  createFlowGroup: (name: string, initialFlowIds?: string[]) => Promise<MobileFlowGroup | undefined>;
  renameFlowGroup: (groupId: string, name: string, expectedVersion: number) => Promise<void>;
  reorderFlowGroups: (groupIds: string[]) => Promise<void>;
  deleteFlowGroup: (groupId: string, expectedVersion?: number) => Promise<void>;
  setSidebarSortMode: (mode: 'recent' | 'manual') => Promise<void>;
  reorderSidebarItems: (itemOrder: MobileSidebarItemRef[]) => Promise<void>;
  reorderSidebarPins: (pins: MobileSidebarItemRef[]) => Promise<void>;
  loadGroupConversation: (groupChatId: string, sessionId?: string) => Promise<string | undefined>;
  sendGroupMessage: (
    groupChatId: string,
    sessionId: string | undefined,
    text: string,
    replyToMessageId?: string,
    contextRefs?: StructuredContextRef[],
    cardAction?: MessageCardActionMeta,
  ) => Promise<
    | {
        groupSessionId?: string;
        sessionId?: string;
        rolledOverFromSessionId?: string;
        rolloverReason?: 'daily_idle' | 'context_threshold';
      }
    | undefined
  >;
  cancelGroupRound: (roundId: string) => Promise<void>;
  cancelGroupMemberRun: (runId: string) => Promise<void>;
  createGroupChat: (input: {
    name: string;
    memberBotIds: string[];
    leadBotId?: string;
    defaultResponder: 'lead' | 'mentions_only';
    groupId?: string;
    instructions?: string;
  }) => Promise<MobileGroupChat | undefined>;
  createGroupChatFromBot: (input: {
    sourceBotId: string;
    sourceSessionId?: string;
    memberBotIds: string[];
    name: string;
    defaultResponder: 'lead' | 'mentions_only';
    groupId?: string;
    instructions?: string;
    includeRecentSummary: boolean;
  }) => Promise<MobileGroupChat | undefined>;
  updateGroupChat: (
    groupChatId: string,
    expectedVersion: number,
    patch: {
      name?: string;
      instructions?: string;
      defaultResponder?: 'lead' | 'mentions_only';
      groupId?: string | null;
    },
  ) => Promise<void>;
  updateGroupChatMembers: (
    groupChatId: string,
    expectedVersion: number,
    patch: { addBotIds?: string[]; removeBotIds?: string[]; leadBotId?: string },
  ) => Promise<void>;
  archiveGroupChat: (groupChatId: string, expectedVersion: number) => Promise<void>;
  restoreGroupChat: (groupChatId: string, expectedVersion: number) => Promise<void>;
  createGroupSession: (
    groupChatId: string,
    title?: string,
    options?: { projectId?: string },
  ) => Promise<MobileGroupSession | undefined>;
  renameGroupSession: (groupChatId: string, groupSessionId: string, title: string) => Promise<void>;
  setGroupSessionPinned: (groupChatId: string, groupSessionId: string, pinned: boolean) => Promise<void>;
  markGroupSessionRead: (groupChatId: string, groupSessionId: string) => Promise<void>;
  archiveGroupSession: (groupChatId: string, groupSessionId: string) => Promise<void>;
  restoreGroupSession: (groupChatId: string, groupSessionId: string) => Promise<void>;
  deleteGroupSession: (groupChatId: string, groupSessionId: string) => Promise<void>;
  retryGroupMemberRun: (runId: string) => Promise<void>;
  getGroupRound: (roundId: string) => Promise<MobileGroupRound | null>;
  listModels: () => Promise<MobileModelCatalog>;
  selectBotModel: (botId: string, selection: Record<string, unknown>) => Promise<void>;
  listControlActions: (params: {
    botId?: string;
    sessionId?: string;
    runId?: string;
  }) => Promise<MobileControlActionRecord[]>;
  undoControlAction: (actionId: string) => Promise<void>;
  listBotMemory: (
    botId: string,
    query?: string,
    statusFilter?: 'active' | 'paused' | 'retired' | 'all',
  ) => Promise<{ items: MobileMemoryItem[]; budget: MobileMemoryBudget | null }>;
  listBotFollowUps: (botId: string) => Promise<MobileFollowUpRecord[]>;
  respondFollowUp: (botId: string, followUp: MobileFollowUpRecord, text: string) => Promise<void>;
  ignoreFollowUp: (botId: string, followUp: MobileFollowUpRecord) => Promise<void>;
  closeFollowUp: (botId: string, followUp: MobileFollowUpRecord) => Promise<void>;
  getConversationContext: (botId: string, sessionId?: string) => Promise<MobileSessionContextSnapshot | null>;
  compactConversation: (botId: string, sessionId: string) => Promise<void>;
  forkConversation: (
    botId: string,
    sessionId: string,
    fromMessageId: string,
    title?: string,
  ) => Promise<MobileConversationItem | undefined>;
  listArchivedConversations: (botId: string) => Promise<MobileConversationItem[]>;
  restoreConversation: (botId: string, sessionId: string, expectedVersion?: number) => Promise<void>;
  previewRewind: (botId: string, sessionId: string, targetMessageId: string) => Promise<MobileRewindPreview | null>;
  commitRewind: (
    botId: string,
    sessionId: string,
    targetMessageId: string,
    options?: { restoreFiles?: boolean },
  ) => Promise<MobileRewindCommitResult | null>;
  listRuns: (params?: MobileRunListParams) => Promise<MobileRunSummary[]>;
  getRunDetail: (runId: string, options?: { throwOnError?: boolean }) => Promise<MobileRunDetail | null>;
  listRunChildren: (runId: string) => Promise<MobileRunChildRecord[]>;
  listRunEvents: (runId: string, options?: { afterSeq?: number; limit?: number }) => Promise<MobileRunEventRecord[]>;
  exportFlowRunMarkdown: (
    runId: string,
    includeSteps?: boolean,
  ) => Promise<{ fileName: string; markdown: string } | null>;
  inspectRunDetail: (runId: string, options?: { throwOnError?: boolean }) => Promise<MobileRunInspectDetail | null>;
  listAllRunSteps?: (
    runId: string,
    options?: { offset?: number; limit?: number },
  ) => Promise<{
    steps: NonNullable<MobileRunInspectDetail['steps']>;
    total: number;
    offset: number;
    hasMore: boolean;
  } | null>;
  respondAttention: (
    attentionId: string,
    decision: 'allow' | 'deny',
    options?: { answer?: string; confirmedHighRisk?: boolean; rememberForSession?: boolean },
  ) => Promise<void>;
  respondHostAttention: (
    hostId: string,
    attentionId: string,
    decision: 'allow' | 'deny',
    options?: { answer?: string; confirmedHighRisk?: boolean; rememberForSession?: boolean },
  ) => Promise<void>;
  getAttentionFullPayload: (
    attentionId: string,
    hostId?: string,
  ) => Promise<{
    attentionId: string;
    rawArguments: string;
    fullByteLength: number;
    truncated: boolean;
    capped?: boolean;
  } | null>;
  submitA2uiAction: (input: A2uiSurfaceActionInput) => Promise<void>;
  respondSwitchOffer: (params: { runId: string; accept: boolean; candidateIndex?: number }) => Promise<void>;
  fetchUnifiedInbox: (hostId?: string) => Promise<UnifiedInboxSnapshot | null>;
  dismissInboxItems: (itemIds: string[], hostId?: string) => Promise<InboxDismissResponse>;
  undismissInboxItems: (itemIds: string[], hostId?: string) => Promise<{ restoredCount: number }>;
  runInboxBatchAction: (
    action: InboxBatchActionType,
    targets: InboxBatchTarget[],
    hostId?: string,
  ) => Promise<InboxBatchActionResponse>;
  markAllInboxRead: (scope?: 'all' | 'bots' | 'groups', hostId?: string) => Promise<InboxMarkAllReadResponse>;
  undoInboxAction: (undoToken: string, hostId?: string) => Promise<InboxUndoResponse>;
  listFlowRetrospective: (
    flowId: string,
    options?: { includeHistory?: boolean; limit?: number },
    hostId?: string,
  ) => Promise<MobileFlowRetrospectiveListResponse>;
  triggerFlowRetrospective: (
    flowId: string,
    hostId?: string,
  ) => Promise<{ kind?: 'stage_a' | 'queued'; suggestion?: { id: string }; run?: { id: string } }>;
  applyFlowOptimization: (
    params: { suggestionId: string; expectedFlowVersion: number; rerunAfterApply?: boolean },
    hostId?: string,
  ) => Promise<{
    flow: MobileFlowSummary;
    undoToken?: string;
    rerunId?: string;
  }>;
  rollbackFlowOptimization: (
    params: { suggestionId: string; force?: boolean },
    hostId?: string,
  ) => Promise<{ flow: MobileFlowSummary }>;
  dismissFlowOptimization: (suggestionId: string, hostId?: string) => Promise<{ undoToken?: string }>;
  undoFlowOptimization: (
    undoToken: string,
    hostId?: string,
  ) => Promise<{ kind: 'apply' | 'dismiss'; flow?: MobileFlowSummary }>;
  applySkillLearningSuggestion: (
    params: { id: string; expectedRevision?: number },
    hostId?: string,
  ) => Promise<{
    applied: true;
    suggestionId: string;
    skillId: string;
    skillName: string;
    skillVersion: number;
    controlActionId?: string;
  }>;
  dismissSkillLearningSuggestion: (id: string, hostId?: string) => Promise<{ dismissed: true; suggestionId: string }>;
  undoInboxControlAction: (actionId: string, hostId?: string) => Promise<{ ok: true; alreadyUndone?: boolean }>;
  handoffFlowOptimizationToBot: (
    params: { suggestionId: string; botId?: string; sessionMode?: 'new' | 'latest'; note?: string },
    hostId?: string,
  ) => Promise<{ botId: string; sessionId: string; runId?: string }>;
  rollbackFlowVersion: (
    params: { flowId: string; targetVersion: number; expectedVersion: number; confirmedHighRisk?: boolean },
    hostId?: string,
  ) => Promise<MobileFlowSummary>;
  getFlow: (flowId: string) => Promise<MobileFlowSummary | null>;
  getFlowDetail: (
    flowId: string,
  ) => Promise<{ flow: MobileFlowSummary; history: MobileFlowRunRecord[]; historyError?: unknown } | null>;
  getFlowVersion: (flowId: string, version: number) => Promise<MobileFlowSummary | null>;
  attachFlowRun: (
    runId: string,
    flowId: string,
    snapshot?: { status?: string; text?: string; stepResults?: Record<string, unknown> },
  ) => Promise<void>;
  reconcileTerminalRun: (
    runId: string,
    snapshot: {
      status: string;
      text?: string;
      reasoning?: string;
      error?: string;
      errorDetail?: string | Record<string, unknown>;
      endedAt?: number;
      lastSeq?: number;
      result?: Record<string, unknown>;
      steps?: unknown[];
    },
  ) => void;
  startFlow: (
    flowId: string,
    input?: Record<string, unknown>,
    fields?: readonly MobileFlowInputField[],
    options?: { fromStepId?: string; onlyStepId?: string; modelOverride?: Record<string, unknown> },
  ) => Promise<string | undefined>;
  rerunFlow: (
    runId: string,
    flowId: string,
    options?: { fromStepId?: string; onlyStepId?: string; modelOverride?: Record<string, unknown> },
  ) => Promise<string | undefined>;
  setFlowPaused: (flowId: string, expectedVersion: number, paused: boolean) => Promise<MobileFlowSummary | undefined>;
  applyFlowOps: (
    flowId: string,
    expectedVersion: number,
    ops: readonly FlowGraphOp[],
  ) => Promise<MobileFlowSummary | undefined>;
  exportFlowFile: (
    flowId: string,
  ) => Promise<{ formatVersion: number; exportedAt: string; flow: Record<string, unknown> } | undefined>;
  importFlowFile: (
    payload: Record<string, unknown>,
    name?: string,
  ) => Promise<{ flow: MobileFlowSummary | null; pausedByDefault: boolean; warnings?: string[] } | undefined>;
  resumePausedFlowRun: (runId: string) => Promise<void>;
  handoffFlowToBot: (
    runId: string,
    botId: string,
    options?: {
      targetKind?: 'bot' | 'group';
      groupChatId?: string;
      sessionMode?: 'new' | 'latest';
      note?: string;
    },
  ) => Promise<
    | {
        targetKind?: 'bot' | 'group';
        botId?: string;
        groupChatId?: string;
        sessionId?: string;
        groupSessionId?: string;
        roundId?: string;
        runId?: string;
        runIds?: string[];
      }
    | undefined
  >;
  toggleSchedule: (rule: MobileScheduleSummary) => Promise<void>;
  runScheduleNow: (scheduleId: string, expectedVersion?: number) => Promise<string | undefined>;
  triggerScheduleNow: (
    scheduleId: string,
    expectedVersion?: number,
  ) => Promise<{ runId?: string; sessionId?: string } | undefined>;
  listScheduleOccurrences: (scheduleId: string, limit?: number) => Promise<MobileScheduleOccurrence[]>;
  uploadAttachment: (
    owner: { kind: 'bot' | 'flow'; id: string },
    file: { name: string; mimeType: string; bytes: Uint8Array },
    options?: {
      signal?: AbortSignal;
      onProgress?: (progress: { sentChunks: number; totalChunks: number; percent: number; transferId: string }) => void;
    },
  ) => Promise<UploadedMobileAttachment>;
  listWorkspaceFiles: (botId: string, query?: string) => Promise<MobileWorkspaceFileEntry[]>;
  readWorkspaceFile: (
    botId: string,
    relativePath: string,
  ) => Promise<{ relativePath: string; bytes: number; text: string; truncated: boolean }>;
  readWorkspaceImage: (
    botId: string,
    relativePath: string,
  ) => Promise<{ relativePath: string; name: string; mimeType: string; bytes: number; base64: string }>;
  listTurnChanges: (
    params: { botId: string; sessionId: string } | { flowId: string; runId?: string },
  ) => Promise<MobileTurnChangeSetSummary[]>;
  getTurnChangeDetail: (
    params: ({ botId: string; sessionId: string } | { flowId: string }) & { changeSetId: string },
  ) => Promise<MobileTurnChangeSetDetail>;
  applyTurnChangeAction: (
    params: ({ botId: string; sessionId: string } | { flowId: string }) & {
      changeSetId: string;
      action: 'undo' | 'reapply';
      confirmedHighRisk: boolean;
    },
  ) => Promise<{ ok?: boolean; status?: string; conflicts?: Array<{ path: string; reason?: string }> }>;
  listRunArtifacts: (runId: string) => Promise<MobileArtifactRecord[]>;
  downloadArtifact: (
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
  ) => Promise<{
    name: string;
    mimeType: string;
    bytes: Uint8Array;
    sha256: string;
    localUri?: string;
    originalBytes?: number;
    transcoded?: boolean;
    cached?: boolean;
  }>;
  downloadAttachment: (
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
  ) => Promise<{
    name: string;
    mimeType: string;
    bytes: Uint8Array;
    sha256: string;
    localUri?: string;
    originalBytes?: number;
    transcoded?: boolean;
    cached?: boolean;
  }>;
  downloadAttachmentPreview: (
    attachmentId: string,
    owner?: { kind: 'bot' | 'flow'; id: string },
    options?: { maxEdge?: number; nameHint?: string },
  ) => Promise<{
    name: string;
    mimeType: string;
    bytes: number;
    originalBytes: number;
    preview: boolean;
    fullAvailable: boolean;
    localUri?: string;
  }>;
  downloadArtifactPreview: (
    runId: string,
    artifactId: string,
    options?: { maxEdge?: number },
  ) => Promise<{
    name: string;
    mimeType: string;
    bytes: number;
    originalBytes: number;
    preview: boolean;
    fullAvailable: boolean;
    localUri?: string;
  } | null>;
  createBot: (input: {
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
  }) => Promise<MobileBotSummary | undefined>;
  updateBot: (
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
  ) => Promise<MobileBotSummary | undefined>;
  uploadAvatar: (
    dataBase64: string,
    mimeType?: string,
  ) => Promise<{ assetId: string; mimeType: string; bytes: number }>;
  archiveBot: (botId: string, expectedVersion: number) => Promise<void>;
  restoreBot: (botId: string, expectedVersion: number) => Promise<void>;
  deleteBot: (botId: string, expectedVersion: number, deleteDefaultWorkspace?: boolean) => Promise<void>;
  listArchivedBots: () => Promise<MobileBotSummary[]>;
  listArchivedGroupChats: () => Promise<MobileGroupChat[]>;
  deleteGroupChat: (groupChatId: string, expectedVersion: number) => Promise<void>;
  getPushPreferences: () => Promise<{
    pushNotificationLevel: 'needs_me' | 'all' | 'off';
    pushDeliveryMode: string;
  } | null>;
  setPushNotificationLevel: (level: 'needs_me' | 'all' | 'off') => Promise<void>;
  getQuietHours: () => Promise<QuietHoursConfig | null>;
  setQuietHours: (patch: Partial<QuietHoursConfig>) => Promise<QuietHoursConfig | null>;
  getSettingsOverview: (includeUsage7d?: boolean) => Promise<RemoteSettingsOverviewSnapshot | null>;
  getHostUpdateState: () => Promise<RemoteHostUpdateState | null>;
  checkHostUpdates: () => Promise<RemoteHostUpdateState | null>;
  downloadHostUpdate: () => Promise<RemoteHostUpdateState | null>;
  installHostUpdate: (input: RemoteHostUpdateInstallRequest) => Promise<RemoteHostUpdateInstallResult>;
  cancelPendingHostRestart: () => Promise<{ cancelled: boolean; state: RemoteHostUpdateState } | null>;
  getProactiveConfig: (botId: string) => Promise<ProactiveConfigPublic | null>;
  listProactiveAuditLogs: (
    botId: string,
    limit?: number,
  ) => Promise<import('@tidehand/remote-protocol').ProactiveAuditLogPublic[]>;
  saveProactiveConfig: (input: {
    botId: string;
    expectedVersion?: number;
    enabled?: boolean;
    rhythm?: ProactiveConfigPublic['rhythm'];
    cadence?: ProactiveConfigPublic['cadence'];
    autoCaptureLoops?: boolean;
    checklistItems?: ProactiveConfigPublic['checklistItems'];
    dailyTokenBudget?: number;
    dailyNotificationCap?: number;
    activeHoursOverride?: ProactiveConfigPublic['activeHoursOverride'];
  }) => Promise<ProactiveConfigPublic | null>;
  bootstrapProactive: (botId: string) => Promise<void>;
  runProactiveCheckNow: (botId: string) => Promise<void>;
  manageProactiveLoop: (input: {
    botId: string;
    expectedVersion?: number;
    loopId: string;
    action: 'dismiss' | 'resolve' | 'promote';
  }) => Promise<ProactiveConfigPublic | null>;
  sendProactiveFeedbackAction: (input: {
    botId: string;
    sessionId?: string;
    messageId?: string;
    blockId: string;
    action: 'act' | 'dismiss' | 'throttle' | 'pause';
    actionId?: string;
    prompt?: string;
  }) => Promise<void>;
  listBotWaits: (botId: string) => Promise<BotEventWaitPublic[]>;
  closeBotWait: (waitId: string) => Promise<void>;
  setBotNotificationLevel: (botId: string, level: BotNotificationLevel | null) => Promise<void>;
  listWebhooks: () => Promise<InboundWebhookSummary[]>;
  getWebhookRelayStatus: () => Promise<WebhookRelayStatusSummary | null>;
  setWebhookEnabled: (id: string, enabled: boolean) => Promise<InboundWebhookSummary | null>;
  rotateWebhookUrl: (id: string) => Promise<InboundWebhookSummary | null>;
  listWebhookDeliveries: (id: string, limit?: number) => Promise<WebhookDeliveryLogPublic[]>;
  sendTestPush: () => Promise<{
    attempted: number;
    sent: number;
    forwarded: number;
    results: Array<{
      deviceId: string;
      platform: string;
      ok: boolean;
      forwarded: boolean;
      outcome?: string;
      error?: string;
    }>;
  }>;
  listFlowTemplates: () => Promise<MobileFlowTemplate[]>;
  saveFlow: (input: Record<string, unknown>) => Promise<MobileFlowSummary | undefined>;
  archiveFlow: (flowId: string, expectedVersion: number) => Promise<void>;
  restoreFlow: (flowId: string, expectedVersion: number) => Promise<void>;
  deleteFlow: (flowId: string, expectedVersion: number) => Promise<void>;
  previewSchedule: (timing: Record<string, unknown>) => Promise<{ nextAt?: number; next: number[] }>;
  saveSchedule: (input: Record<string, unknown>) => Promise<MobileScheduleSummary | undefined>;
  deleteSchedule: (id: string, expectedVersion: number) => Promise<void>;
  checkScheduleReadiness: (target: {
    kind: 'bot' | 'flow';
    id: string;
  }) => Promise<import('../../features/flows/flowStore').MobileScheduleReadinessReport | null>;
  getBotMemory: (
    botId: string,
    id: string,
  ) => Promise<{ memory: MobileMemoryItem | null; status: 'active' | 'paused' | 'retired' | 'deleted' }>;
  saveBotMemory: (input: {
    botId: string;
    id?: string;
    expectedVersion?: number;
    text: string;
    tier?: 'essential' | 'searchable';
    pinned?: boolean;
    until?: string | null;
  }) => Promise<MobileMemoryItem | undefined>;
  deleteBotMemory: (botId: string, id: string, expectedVersion: number) => Promise<void>;
  setBotMemoryTier: (
    botId: string,
    id: string,
    expectedVersion: number,
    tier: 'essential' | 'searchable',
  ) => Promise<MobileMemoryItem | undefined>;
  setBotMemoryPinned: (
    botId: string,
    id: string,
    expectedVersion: number,
    pinned: boolean,
  ) => Promise<MobileMemoryItem | undefined>;
  setBotMemoryExpiry: (
    botId: string,
    id: string,
    expectedVersion: number,
    until: string | null,
  ) => Promise<MobileMemoryItem | undefined>;
  restoreRetiredBotMemory: (
    botId: string,
    id: string,
    expectedVersion: number,
  ) => Promise<MobileMemoryItem | undefined>;
  curateBotMemoryNow: (botId: string) => Promise<{ queued?: boolean; expiryOnly?: boolean }>;
  previewUndoMemoryCuration: (botId: string, batchId: string) => Promise<MobileMemoryUndoPreview>;
  undoMemoryCurationBatch: (
    botId: string,
    batchId: string,
    mode?: 'strict' | 'skip_conflicts',
  ) => Promise<MobileMemoryUndoResult>;
  getMemoryReviewSettings: (botId: string) => Promise<MobileMemoryReviewSettings | null>;
  saveMemoryReviewSettings: (
    botId: string,
    input: { writeMode: MobileMemoryReviewWriteMode; expectedVersion?: number },
  ) => Promise<MobileMemoryReviewSettings>;
  listMemoryCandidates: (botId: string) => Promise<MobileMemoryCandidate[]>;
  applyMemoryCandidate: (
    botId: string,
    candidateId: string,
    expectedVersion: number,
    editedText?: string,
  ) => Promise<void>;
  rejectMemoryCandidate: (botId: string, candidateId: string, expectedVersion: number) => Promise<void>;
  askSideQuestion: (
    botId: string,
    sessionId: string,
    question: string,
    anchorMessageId?: string,
  ) => Promise<MobileSideQuestionResult | null>;
  deleteConversationMessage: (botId: string, sessionId: string, messageId: string) => Promise<void>;
  listBotTasks: (botId: string, sessionId?: string, includeTerminal?: boolean) => Promise<MobileAsyncBotTask[]>;
  cancelBotTask: (taskId: string) => Promise<void>;
  searchGlobal: (query: string, limit?: number) => Promise<MobileGlobalSearchHit[]>;
  listLibrary: (params?: MobileLibraryListParams) => Promise<MobileLibraryListResponse>;
  getLibraryItem: (itemId: string) => Promise<MobileLibraryItem>;
  previewLibraryItem: (itemId: string, sheet?: string) => Promise<MobileLibraryPreviewPayload>;
  stageLibraryItemToBot: (itemId: string, botId: string) => Promise<MobileLibraryStageToTargetResult>;
  getUsageSummary: (range?: 'today' | '7d' | '30d' | 'all') => Promise<MobileUsageSummary | null>;
  getUsageBreakdown: (
    range?: 'today' | '7d' | '30d' | 'all',
  ) => Promise<{ model: MobileUsageBreakdownRow[]; executor: MobileUsageBreakdownRow[] }>;
  getUsageQuotas: (options?: MobileUsageQuotasRequest) => Promise<MobileUsageQuotasResult | null>;
  listMcpServers: () => Promise<MobileMcpServerSummary[]>;
  listChannels: () => Promise<MobileChannelSummary[]>;
  listMcpOptOuts: (executorOrBotId?: string | { kind: 'bot' | 'flow'; id: string }) => Promise<MobileMcpOptOut[]>;
  setMcpServerEnabled: (
    serverId: string,
    enabled: boolean,
    expectedVersion: number,
  ) => Promise<MobileMcpServerSummary | undefined>;
  bindMcpServerToBot: (
    executorOrBotId: string | { kind: 'bot' | 'flow'; id: string },
    serverId: string,
  ) => Promise<void>;
  unbindMcpServerFromBot: (
    executorOrBotId: string | { kind: 'bot' | 'flow'; id: string },
    serverId: string,
  ) => Promise<void>;
  listSkills: () => Promise<MobileSkillSummary[]>;
  listSystemSkills: () => Promise<MobileSkillSummary[]>;
  listSkillsForExecutor: (
    executorOrBotId: string | { kind: 'bot' | 'flow'; id: string },
  ) => Promise<MobileExecutorSkillsPayload>;
  inspectSkill: (skillId: string, executor?: { kind: 'bot' | 'flow'; id: string }) => Promise<MobileSkillDetail | null>;
  setSkillEnabled: (
    skillId: string,
    enabled: boolean,
    expectedVersion: number,
  ) => Promise<MobileSkillSummary | undefined>;
  bindSkillToBot: (executorOrBotId: string | { kind: 'bot' | 'flow'; id: string }, skillId: string) => Promise<void>;
  unbindSkillFromBot: (
    executorOrBotId: string | { kind: 'bot' | 'flow'; id: string },
    skillId: string,
  ) => Promise<void>;
  trustWorkspaceSkills: (
    executorOrBotId: string | { kind: 'bot' | 'flow'; id: string },
    trusted: boolean,
  ) => Promise<{ trusted: boolean }>;
  getSkillLearningSettings: () => Promise<{ enabled: boolean; version: number } | null>;
  getPendingSkillSuggestionsCount: () => Promise<number>;
  saveSkillLearningSettings: (
    enabled: boolean,
    expectedVersion?: number,
  ) => Promise<{ enabled: boolean; version: number }>;
  listWorkspaceTree: (
    botId: string,
    query?: string,
  ) => Promise<{ roots: string[]; items: MobileWorkspaceTreeEntry[]; truncated: boolean }>;
  fetchModelReadiness: () => Promise<MobileModelReadinessSummary | null>;
  fetchOnboardingTemplates: () => Promise<MobileBotTemplate[]>;
  fetchOnboardingTemplateCatalog: () => Promise<MobileOnboardingTemplateCatalog>;
  connectHostFreeOpenCode: () => Promise<void>;
  openDesktopSettings: (route?: string) => Promise<void>;
  planOnboardingBlueprint: (input: {
    prompt: string;
    preferredKind?: 'auto' | 'bot' | 'flow';
  }) => Promise<{ blueprint: MobileOnboardingBlueprint; fallbackReason?: string } | null>;
  commitOnboardingBlueprint: (input: {
    blueprint: MobileOnboardingBlueprint;
    runInitialTask?: boolean;
  }) => Promise<MobileOnboardingCommitResult | null>;
  startRemoteDeviceOAuth: (presetId: string) => Promise<MobileDeviceOAuthStatus | null>;
  getRemoteOAuthStatus: (sessionId: string) => Promise<MobileDeviceOAuthStatus | null>;
  cancelRemoteOAuth: (sessionId: string) => Promise<void>;
  commitRemoteOAuth: (sessionId: string, poolMode?: 'pooled' | 'standalone') => Promise<void>;
  getUserProfile: () => Promise<{
    id: 'owner';
    version: number;
    displayName: string;
    supportsDisplayName: boolean;
    suggestedDisplayName?: string;
    text: string;
    updatedAt: number;
    bytes: number;
    maxBytes: number;
  } | null>;
  saveUserProfile: (input: { displayName?: string; text?: string; expectedVersion?: number }) => Promise<{
    id: 'owner';
    version: number;
    displayName: string;
    text: string;
    updatedAt: number;
    bytes: number;
    maxBytes: number;
  } | null>;
  clearLocalOfflineCache: () => Promise<void>;
  disconnectAndReset: () => Promise<void>;
  listProjects: () => Promise<MobileProjectSummary[]>;
  getProject: (projectId: string) => Promise<MobileProjectDetail>;
  listProjectDir: (params: {
    projectId: string;
    relDir?: string;
    filter?: 'all' | 'md' | 'pdf' | 'media' | 'sheet';
    sort?: 'name' | 'recent';
    includeFrontmatter?: boolean;
  }) => Promise<MobileProjectDirResponse>;
  readProjectFile: (projectId: string, relPath: string) => Promise<MobileProjectFileReadResult>;
  writeProjectFile: (params: {
    projectId: string;
    relPath: string;
    content: string;
    expectedSha256?: string;
    autoTouchFrontmatter?: boolean;
  }) => Promise<{ relPath: string; sha256: string; bytes: number; mtimeMs: number }>;
  patchProjectFrontmatter: (params: {
    projectId: string;
    relPath: string;
    patch: Record<string, string | string[] | number | boolean | null>;
    expectedSha256?: string;
  }) => Promise<{
    relPath: string;
    sha256: string;
    bytes: number;
    mtimeMs: number;
    frontmatter?: Record<string, string | string[] | number | boolean>;
  }>;
  createProjectEntry: (params: {
    projectId: string;
    parentRelDir?: string;
    name: string;
    kind: 'md' | 'thesis' | 'csv' | 'folder';
    initialContent?: string;
  }) => Promise<{ relPath: string; kind: 'file' | 'dir'; sha256?: string }>;
  uploadProjectFile: (params: MobileProjectFileUploadParams) => Promise<MobileProjectFileUploadResult>;
  downloadProjectFile: (params: {
    projectId: string;
    relPath: string;
    signal?: AbortSignal;
    onProgress?: (percent: number) => void;
  }) => Promise<{ name: string; mimeType: string; bytes: Uint8Array; sha256: string }>;
  listProjectConversations: (params: {
    projectId: string;
    relPath?: string;
    entityId?: string;
    query?: string;
    limit?: number;
  }) => Promise<MobileProjectConversationSummary[]>;
  listProjectSchedules: (projectId: string) => Promise<MobileProjectSchedulesSummary>;
  listProjectChanges: (projectId: string, limit?: number) => Promise<MobileProjectChangeSummary[]>;
  getProjectChange: (projectId: string, changeSetId: string) => Promise<MobileProjectChangeDetail>;
  undoProjectChange: (projectId: string, changeSetId: string) => Promise<unknown>;
  reapplyProjectChange: (projectId: string, changeSetId: string) => Promise<unknown>;
  revertProjectChangeHunk: (params: {
    projectId: string;
    changeSetId: string;
    path: string;
    hunkIndex: number;
  }) => Promise<MobileProjectChangeDetail>;
  getProjectFileThumb: (projectId: string, relPath: string) => Promise<MobileProjectThumbResult>;
  analyzeProjectImage: (params: {
    projectId: string;
    relPath: string;
    language?: string;
  }) => Promise<MobileProjectAnalyzeImageResult>;
  transcribeProjectAudio: (params: {
    projectId: string;
    relPath: string;
    mode?: 'auto' | 'local' | 'cloud';
    language?: 'auto' | 'zh' | 'en';
  }) => Promise<MobileProjectTranscribeAudioResult>;
  previewProjectFile: (params: {
    projectId: string;
    relPath: string;
    sheet?: string;
  }) => Promise<MobileProjectRichPreviewResult>;
  getProjectPdfInfo: (projectId: string, relPath: string) => Promise<MobileProjectPdfInfoResult>;
  runProjectAiInlineEdit: (params: {
    projectId: string;
    relPath: string;
    selectionText: string;
    instruction: string;
    prefixContext?: string;
    suffixContext?: string;
    requestId?: string;
    language?: string;
  }) => Promise<MobileProjectAiInlineEditResult>;
  cancelProjectAiInlineEdit: (params: { projectId: string; requestId: string }) => Promise<{ cancelled: boolean }>;
  approveProjectAutomation: (params: { projectId: string; key: string; sha256: string }) => Promise<unknown>;
  evaluateProjectCrossTopicNudge: (params: {
    sessionReferencedRelPaths: readonly string[];
    turnCount: number;
    openedFileRelPath: string;
  }) => Promise<{
    shouldNudge: boolean;
    currentFocusDir?: string;
    newTargetDir?: string;
    newFileRelPath?: string;
  }>;
  startProjectWatch: (
    projectId: string,
  ) => Promise<{ watchId?: string; active: boolean; stop: () => Promise<void> } | null>;
  stopProjectWatch: (projectId: string, watchId?: string) => Promise<void>;
  updateProject: (params: {
    projectId: string;
    expectedVersion?: number;
    name?: string;
    icon?: string;
    color?: string;
    leadBotId?: string;
    inboxDir?: string;
    immutableDirs?: string[];
    autoRolloverEnabled?: boolean;
  }) => Promise<{ project: MobileProjectSummary }>;
  archiveProject: (params: { projectId: string; archived: boolean }) => Promise<{ project: MobileProjectSummary }>;
  deleteProject: (params: { projectId: string; removeMetadataDir?: boolean }) => Promise<{ deleted: boolean }>;
  linkProjectEntity: (params: {
    projectId: string;
    kind: 'bot' | 'group' | 'flow';
    entityId: string;
  }) => Promise<{ project: MobileProjectSummary }>;
  unlinkProjectEntity: (params: {
    projectId: string;
    kind: 'bot' | 'group' | 'flow';
    entityId: string;
  }) => Promise<{ project: MobileProjectSummary }>;
  listProjectMemoryFiles: (projectId: string) => Promise<{ files: MobileProjectMemoryFileSummary[] }>;
  deleteProjectMemoryFile: (projectId: string, fileName: string) => Promise<{ deleted: boolean }>;
  listProjectMemoryProposals: (
    projectId: string,
    status?: 'pending' | 'applied' | 'rejected' | 'all',
  ) => Promise<{ proposals: MobileProjectMemoryProposal[] }>;
  applyProjectMemoryProposal: (params: {
    projectId: string;
    proposalId: string;
    editedContent?: string;
    forceOverwrite?: boolean;
  }) => Promise<{ applied: boolean; proposal?: MobileProjectMemoryProposal }>;
  rejectProjectMemoryProposal: (params: {
    projectId: string;
    proposalId: string;
  }) => Promise<{ rejected: boolean; undoToken?: string }>;
  exportProjectConfigBundle: (projectId: string) => Promise<{ bundle: Record<string, unknown> }>;
  importProjectConfigBundle: (params: {
    projectId: string;
    bundle: Record<string, unknown>;
  }) => Promise<{ imported: boolean }>;
  rebuildProjectIndex: (projectId: string) => Promise<{ indexedFiles: number }>;
  getProjectPropertiesSummary: (projectId: string) => Promise<MobileProjectPropertiesSummary>;
  listHostDirs: (params?: { path?: string; showHidden?: boolean }) => Promise<MobileHostDirListResult>;
  createHostDir: (params: { parentPath: string; name: string }) => Promise<{ entry: MobileHostDirEntry }>;
  listProjectTemplates: () => Promise<MobileProjectTemplateItem[]>;
  createProject: (params: {
    name: string;
    rootPath: string;
    leadBotId: string;
    templateId?: string;
    icon?: string;
    color?: string;
  }) => Promise<{ project: MobileProjectSummary }>;
  listProjectSharing: (projectId: string) => Promise<{ projectId: string; members: MobileProjectSharingMember[] }>;
  updateProjectSharing: (params: {
    projectId: string;
    principalId: string;
    expectedVersion?: number;
    mode: 'none' | 'view_only' | 'collaborate';
    conversationMode?: 'isolated' | 'shared';
    excludedSubdirs?: string[];
    syncBaseExecutors?: boolean;
  }) => Promise<{ member: MobileProjectSharingMember }>;
  updateProjectFrontmatter: (params: {
    projectId: string;
    relPath: string;
    patch: Record<string, MobileProjectFrontmatterValue | null>;
    expectedSha256?: string;
  }) => Promise<{
    relPath: string;
    sha256: string;
    content: string;
    frontmatter?: Record<string, MobileProjectFrontmatterValue>;
  }>;
  renameProjectEntry: (params: {
    projectId: string;
    relPath: string;
    newName: string;
  }) => Promise<{ oldRelPath: string; newRelPath: string }>;
  moveProjectEntry: (params: {
    projectId: string;
    relPath: string;
    targetParentRelDir?: string;
  }) => Promise<{ oldRelPath: string; newRelPath: string }>;
  trashProjectEntry: (params: { projectId: string; relPath: string }) => Promise<{ relPath: string; trashed: true }>;
  togglePinProjectFile: (params: {
    projectId: string;
    relPath: string;
  }) => Promise<{ relPath: string; pinned: boolean; pinnedFiles: string[] }>;
  saveProjectAsset: (params: {
    projectId: string;
    currentRelPath?: string;
    fileName?: string;
    dataBase64: string;
  }) => Promise<{ relPath: string; markdownRelPath: string; bytes: number }>;
  searchProject: (params: { projectId: string; query: string; limit?: number }) => Promise<MobileProjectSearchResult>;
  listProjectBacklinks: (projectId: string, relPath: string) => Promise<MobileProjectBacklinkEntry[]>;
  readProjectMemory: (
    projectId: string,
    fileName?: string,
  ) => Promise<{ content: string; sha256: string; bytes: number }>;
  writeProjectMemory: (params: {
    projectId: string;
    content: string;
    expectedSha256?: string;
    fileName?: string;
  }) => Promise<{ sha256: string; bytes: number }>;
}

export type RemoteAppActionsValue = Omit<
  RemoteAppContextValue,
  | 'bootReady'
  | 'demoMode'
  | 'language'
  | 'testEntryEnabled'
  | 'relayEnv'
  | 'connectionState'
  | 'pairingState'
  | 'activeHost'
  | 'hostPoolEntries'
  | 'pushStatus'
  | 'gmsAvailable'
  | 'nonGmsKeepaliveMode'
  | 'hostSummary'
  | 'effectiveAcl'
  | 'hostCapabilities'
  | 'securityEvents'
  | 'bots'
  | 'botGroups'
  | 'flowGroups'
  | 'sidebarPrefs'
  | 'groupChats'
  | 'groupSessionsByChat'
  | 'groupMessagesBySession'
  | 'conversationsByBot'
  | 'messagesBySession'
  | 'hasMoreBySession'
  | 'activeRuns'
  | 'activeRunsBySession'
  | 'activeRunsByGroupSession'
  | 'activeRunByFlow'
  | 'activeBotIds'
  | 'queuedBySession'
  | 'flows'
  | 'schedules'
  | 'attentions'
  | 'allPendingAttentions'
  | 'pendingAttentionCount'
>;
