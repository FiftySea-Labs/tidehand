import '../transport/polyfills';
import type React from 'react';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, Platform, type AppStateStatus } from 'react-native';
import Constants from 'expo-constants';
import * as FileSystem from 'expo-file-system';
import * as Localization from 'expo-localization';
import * as Network from 'expo-network';
import { router, usePathname } from 'expo-router';
import { isTabRouteHref, resolveTabReturnAction } from '../features/navigation/tabletShell';
import type { EntityAvatarConfig } from '@tidehand/avatar-kit';
import {
  fallbackMobileBotTemplates,
  type MobileBotTemplate,
  type MobileDeviceOAuthStatus,
  type MobileModelReadinessSummary,
  type MobileOnboardingBlueprint,
  type MobileOnboardingCommitResult,
} from '../features/onboarding/onboardingTypes';
import type { MentionCandidate, StructuredContextRef } from '@tidehand/composer-kit';
import { reconcileReconnectedHost } from '@tidehand/remote-client';
import {
  buildLegacyInboxSnapshot,
  isIosAtsSafeDirectEndpoint,
  parseRemoteSettingsOverview,
  RemoteProtocolError,
  unwrapQuietHoursResponse,
  WorkspaceFrameCache,
  type BotEventWaitPublic,
  type BotNotificationLevel,
  type ConnectionState,
  type EffectiveAclView,
  type FlowGraphOp,
  type InboundWebhookSummary,
  type InboxBatchActionResponse,
  type InboxBatchActionType,
  type InboxBatchTarget,
  type InboxDismissResponse,
  type InboxMarkAllReadResponse,
  type InboxUndoResponse,
  type LegacyAttentionInput,
  type MobileAppState,
  type MobileLocationSnapshot,
  type MobileNetworkKind,
  type PairUriPayload,
  type ProactiveConfigPublic,
  type QuietHoursConfig,
  type RelayEnvironment,
  type RemoteRpcClient,
  type RemoteSettingsOverviewSnapshot,
  type RemoteTopic,
  type UnifiedInboxSnapshot,
  type WebhookDeliveryLogPublic,
  type WebhookRelayStatusSummary,
} from '@tidehand/remote-protocol';
import { clearFormatCaches, setCurrentMobileLanguage, type MobileLanguage } from '../i18n';
import type { MobileFlowRetrospectiveListResponse } from '../features/flows/flowRetrospective';
import {
  getRemoteLibraryItem,
  listRemoteLibrary,
  previewRemoteLibraryItem,
  stageRemoteLibraryToBot,
  type MobileLibraryItem,
  type MobileLibraryListParams,
  type MobileLibraryListResponse,
  type MobileLibraryPreviewPayload,
  type MobileLibraryStageToTargetResult,
} from '../features/library/libraryClient';
import { buildMobileClientContext } from '../features/location/locationClient';
import { clearSessionLocationGrantsForHost } from '../features/location/locationPreferences';
import {
  clearMobileAvatarMemoryCache,
  seedMobileAvatarCache,
  setMobileAvatarFetcher,
  type RemoteAvatarBlob,
} from '../features/media/avatarCache';
import { clearAttachmentThumbnailCache } from '../components/ChatAttachmentGallery';
import { clearAllOfflineMediaDirs, getHostArtifactsDir, wipeHostMediaDir } from '../features/media/hostMediaCache';
import {
  buildWorkspaceMetaPatch,
  createDebouncedMetaPersister,
  projectMetaSnapshotToMobileState,
  toCacheableConversations,
  toCacheableGroupMessages,
} from '../features/cache/workspaceCacheBridge';
import { bindSharedMobileDraftStore } from '../features/composer/draftStore';
import { bindRosterPrefsStorage, useRosterPrefsStore } from '../features/groups/rosterPrefsStore';
import {
  createAttentionController,
  formatMobileA2uiActionMessage,
  type A2uiSurfaceActionInput,
  type MobileAttentionItem,
} from '../features/attention/attentionStore';
import {
  createBotChatController,
  type MobileActiveRunStream,
  type MobileBotSummary,
  type MobileChatAttachment,
  type MobileChatMessage,
  type MobileConversationItem,
  type MobileHydratedActiveRun,
  type MobileModelCatalog,
} from '../features/bots/botChatStore';
import { projectGroupMessages, projectStreamMessages } from '../features/bots/streamProjection';
import {
  createStreamBatcher,
  deriveRunIndexes,
  isRunStatusActive,
  resetAllRemoteStores,
  shouldApplyRunSnapshot,
  useAttentionStore,
  useChatStore,
  useFlowStore,
  useHostSessionStore,
  useRosterStore,
  useRunStreamStore,
  type WorkspaceHydrationState,
} from '../stores/remoteStores';
import {
  normalizeUsageBreakdownRows,
  type MobileControlActionRecord,
  type MobileExecutorSkillsPayload,
  type MobileFlowTemplate,
  type MobileFollowUpRecord,
  type MobileGlobalSearchHit,
  type MobileMcpOptOut,
  type MobileChannelSummary,
  type MobileMcpServerSummary,
  type MobileMemoryBudget,
  type MobileMemoryCandidate,
  type MobileMemoryItem,
  type MobileMemoryUndoPreview,
  type MobileMemoryUndoResult,
  type MobileRewindPreview,
  type MobileRunInspectDetail,
  type MobileSessionContextSnapshot,
  type MobileSideQuestionResult,
  type MobileSkillDetail,
  type MobileSkillSummary,
  type MobileUsageBreakdownRow,
  type MobileUsageQuotasResult,
  type MobileUsageSummary,
  type MobileWorkspaceTreeEntry,
} from '../features/bots/controlAndInsightsStore';
import type {
  MobileBotGroup,
  MobileGroupChat,
  MobileGroupMessage,
  MobileGroupRound,
  MobileGroupSession,
  MobileSidebarItemRef,
  MobileSidebarPrefs,
} from '../features/groups/groupChatStore';
import {
  applyRemoteTurnChangeAction,
  downloadArtifactChunked,
  downloadAttachmentChunked,
  getRemoteTurnChangeDetail,
  listRemoteRunArtifacts,
  listRemoteTurnChanges,
  listRemoteWorkspaceFiles,
  readRemoteWorkspaceFile,
  type MobileArtifactRecord,
  type MobileTurnChangeSetDetail,
  type MobileTurnChangeSetSummary,
  type MobileWorkspaceFileEntry,
} from '../features/files/diffAndFilesStore';
import {
  createMultiHostPool,
  type HostPoolConnectionHandle,
  type HostPoolEntryState,
  type HostPoolProfile,
} from '../features/hosts/hostPool';
import { uploadAttachmentChunked } from '../features/media/transferClient';
import { uint8ArrayToBase64 } from '../features/media/binaryUtils';
import {
  createNativePushSealBridge,
  resolveNativePushToken,
  subscribeNativePushTokenChanges,
} from '../features/notifications/nativePushToken';
import {
  formatKeepaliveNotificationCopy,
  NON_GMS_KEEPALIVE_STORAGE_KEY,
  normalizeKeepaliveMode,
  shouldRunNonGmsKeepalive,
  type NonGmsKeepaliveMode,
} from '../features/notifications/nonGmsKeepalive';
import {
  dismissDeliveredAttentionNotifications,
  dismissDeliveredNotificationsForHost,
  presentLocalNotification,
  registerNotificationCategories,
  startNotificationResponseListener,
} from '../features/notifications/notificationRuntime';
import { isAndroidGmsAvailable, syncNativeKeepaliveService } from '../features/updates/androidInstallerBridge';
import { runBackgroundQuickApproval } from '../features/notifications/quickApprovalRunner';
import {
  registerHostSealedPush,
  unregisterHostSealedPush,
  type PushRegistrationStatus,
} from '../features/notifications/pushRegistration';
import { createMobileHostManager } from '../features/security/hostManager';
import {
  createFlowController,
  normalizeMobileFlowList,
  normalizeScheduleList,
  type MobileFlowGroup,
  type MobileScheduleOccurrence,
  type MobileScheduleSummary,
  type MobileFlowInputField,
  type MobileFlowRunRecord,
  type MobileFlowSummary,
} from '../features/flows/flowStore';
import {
  isMobileTestBuild,
  loadMobileTestRelayEnv,
  probeMobileOfficialRelay,
  resolveMobileEffectiveRelayUrl,
  saveMobileTestRelayEnv,
  type MobileRelayProbeResult,
} from '../features/testing/testEnvironment';
import { connectPairedHost, MOBILE_REMOTE_CAPABILITIES, type ConnectedHostSession } from '../transport/connectHost';
import { resolveMobileDeviceIdentity } from '../transport/deviceInfo';
import { executePairingSubmission } from '../transport/pairingClient';
import {
  consumePendingHostSwitchId,
  interceptIncomingDeepLink,
  subscribePendingHostSwitch,
} from '../transport/pairIntentStore';
import {
  createEncryptedKeyValueStorage,
  createFileKeyValueStorage,
  createMobileSecretStorage,
  getSharedMobileEncryptedMetaStorage,
  getSharedMobilePrefsStorage,
} from '../transport/persistentStorage';
import type { PairedHostCredential } from '../transport/secureStore';

const LANGUAGE_STORAGE_KEY = 'tidehand.mobile.language.v1';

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
}

export interface PairingProgressState {
  phase: 'idle' | 'submitting' | 'awaiting_approval' | 'connecting' | 'connected' | 'error';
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

interface RemoteAppContextValue {
  bootReady: boolean;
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
  cancelPairing: () => void;
  switchHost: (hostId: string) => Promise<void>;
  renameHost: (hostId: string, alias: string) => Promise<void>;
  removeHost: (hostId: string) => Promise<boolean>;
  refreshWorkspace: () => Promise<void>;
  loadBotConversation: (
    botId: string,
    sessionId?: string,
    options?: { loadOlder?: boolean },
  ) => Promise<string | undefined>;
  createBotConversation: (botId: string, title?: string) => Promise<MobileConversationItem | undefined>;
  renameBotConversation: (botId: string, sessionId: string, title: string) => Promise<void>;
  archiveBotConversation: (botId: string, sessionId: string) => Promise<void>;
  setConversationPinned: (botId: string, sessionId: string, pinned: boolean) => Promise<void>;
  markConversationRead: (botId: string, sessionId: string) => Promise<void>;
  setConversationPlanMode: (botId: string, sessionId: string, enabled: boolean) => Promise<void>;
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
  ) => Promise<void>;
  retryBotMessage: (botId: string, sessionId: string, messageId?: string, runId?: string) => Promise<void>;
  editAndResendBotMessage: (botId: string, sessionId: string, messageId: string, text: string) => Promise<void>;
  steerOrQueueBotMessage: (
    botId: string,
    sessionId: string,
    runId: string | undefined,
    text: string,
  ) => Promise<{ delivery: 'steered' | 'queued'; runId?: string }>;
  updateQueuedMessage: (sessionId: string, runId: string, text: string) => Promise<void>;
  reorderQueuedMessages: (sessionId: string, runIds: string[]) => Promise<void>;
  promoteQueuedToSteer: (sessionId: string, runId: string) => Promise<void>;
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
  loadGroupConversation: (groupChatId: string, sessionId?: string) => Promise<string | undefined>;
  sendGroupMessage: (
    groupChatId: string,
    sessionId: string | undefined,
    text: string,
    replyToMessageId?: string,
    contextRefs?: StructuredContextRef[],
  ) => Promise<void>;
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
  createGroupSession: (groupChatId: string, title?: string) => Promise<MobileGroupSession | undefined>;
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
  commitRewind: (botId: string, sessionId: string, targetMessageId: string) => Promise<void>;
  inspectRunDetail: (runId: string, options?: { throwOnError?: boolean }) => Promise<MobileRunInspectDetail | null>;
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
  handoffFlowOptimizationToBot: (
    params: { suggestionId: string; botId?: string; sessionMode?: 'new' | 'latest'; note?: string },
    hostId?: string,
  ) => Promise<{ botId: string; sessionId: string; runId?: string }>;
  rollbackFlowVersion: (
    params: { flowId: string; targetVersion: number; expectedVersion: number },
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
    options?: { fromStepId?: string; onlyStepId?: string },
  ) => Promise<string | undefined>;
  rerunFlow: (
    runId: string,
    flowId: string,
    options?: { fromStepId?: string; onlyStepId?: string },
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
  ) => Promise<{ flow: MobileFlowSummary | null; pausedByDefault: boolean } | undefined>;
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
  ) => Promise<{ name: string; mimeType: string; bytes: Uint8Array; sha256: string }>;
  downloadAttachment: (
    attachmentId: string,
    owner?: { kind: 'bot' | 'flow'; id: string },
    onProgress?: (percent: number) => void,
  ) => Promise<{ name: string; mimeType: string; bytes: Uint8Array; sha256: string; localUri?: string }>;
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
    permissionPolicy?: 'ask' | 'workspace_auto';
  }) => Promise<MobileBotSummary | undefined>;
  updateBot: (
    botId: string,
    expectedVersion: number,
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
      allowShell?: false;
      permissionPolicy?: 'ask' | 'workspace_auto';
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
  getProactiveConfig: (botId: string) => Promise<ProactiveConfigPublic | null>;
  saveProactiveConfig: (input: {
    botId: string;
    enabled?: boolean;
    cadence?: ProactiveConfigPublic['cadence'];
    checklistItems?: ProactiveConfigPublic['checklistItems'];
    dailyTokenBudget?: number;
    dailyNotificationCap?: number;
    activeHoursOverride?: ProactiveConfigPublic['activeHoursOverride'];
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
  listBotTasks: (
    botId: string,
    sessionId?: string,
    includeTerminal?: boolean,
  ) => Promise<import('../features/bots/botChatStore').MobileAsyncBotTask[]>;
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
  getUsageQuotas: (forceRefresh?: boolean) => Promise<MobileUsageQuotasResult | null>;
  listMcpServers: () => Promise<MobileMcpServerSummary[]>;
  listChannels: () => Promise<MobileChannelSummary[]>;
  listMcpOptOuts: (botId?: string) => Promise<MobileMcpOptOut[]>;
  setMcpServerEnabled: (
    serverId: string,
    enabled: boolean,
    expectedVersion: number,
  ) => Promise<MobileMcpServerSummary | undefined>;
  bindMcpServerToBot: (botId: string, serverId: string) => Promise<void>;
  unbindMcpServerFromBot: (botId: string, serverId: string) => Promise<void>;
  listSkills: () => Promise<MobileSkillSummary[]>;
  listSystemSkills: () => Promise<MobileSkillSummary[]>;
  listSkillsForExecutor: (botId: string) => Promise<MobileExecutorSkillsPayload>;
  inspectSkill: (skillId: string, executor?: { kind: 'bot' | 'flow'; id: string }) => Promise<MobileSkillDetail | null>;
  setSkillEnabled: (
    skillId: string,
    enabled: boolean,
    expectedVersion: number,
  ) => Promise<MobileSkillSummary | undefined>;
  bindSkillToBot: (botId: string, skillId: string) => Promise<void>;
  unbindSkillFromBot: (botId: string, skillId: string) => Promise<void>;
  listWorkspaceTree: (
    botId: string,
    query?: string,
  ) => Promise<{ roots: string[]; items: MobileWorkspaceTreeEntry[]; truncated: boolean }>;
  fetchModelReadiness: () => Promise<MobileModelReadinessSummary | null>;
  fetchOnboardingTemplates: () => Promise<MobileBotTemplate[]>;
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
  clearLocalOfflineCache: () => Promise<void>;
  disconnectAndReset: () => Promise<void>;
}

export type RemoteAppActionsValue = Omit<
  RemoteAppContextValue,
  | 'bootReady'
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

const RemoteAppContext = createContext<RemoteAppContextValue | null>(null);
const RemoteActionsContext = createContext<RemoteAppActionsValue | null>(null);

const secretStorage = createMobileSecretStorage();
const nativePushSealBridge = createNativePushSealBridge();
const cacheStorage = getSharedMobilePrefsStorage();
const encryptedMetaStorage = getSharedMobileEncryptedMetaStorage(secretStorage);
const encryptedPagesStorage = createEncryptedKeyValueStorage({
  inner: createFileKeyValueStorage(),
  secrets: secretStorage,
});
const workspaceCache = new WorkspaceFrameCache(encryptedMetaStorage, Date.now, encryptedPagesStorage);
const draftStore = bindSharedMobileDraftStore(() => encryptedMetaStorage);
bindRosterPrefsStorage(() => cacheStorage);
const metaPersister = createDebouncedMetaPersister(workspaceCache, 1_000);
const hostManager = createMobileHostManager({
  secrets: secretStorage,
  workspaceCache,
  mediaCache: {
    async wipeHostMedia(hostId: string) {
      await wipeHostMediaDir(hostId);
    },
  },
});

const COLD_START_META_TIMEOUT_MS = 1_500;
const QUIET_START_GRACE_MS = 3_500;

function mapNetworkState(state: Network.NetworkState): MobileNetworkKind {
  if (state.isConnected === false || state.type === Network.NetworkStateType.NONE) {
    return 'none';
  }
  if (state.type === Network.NetworkStateType.WIFI || state.type === Network.NetworkStateType.ETHERNET) {
    return 'wifi';
  }
  if (state.type === Network.NetworkStateType.CELLULAR) {
    return 'cellular';
  }
  return 'wifi';
}

function toCacheableMessages(
  messages: readonly MobileChatMessage[],
): Array<{ id: string; role: 'user' | 'assistant'; text: string; createdAt: number }> {
  const out: Array<{ id: string; role: 'user' | 'assistant'; text: string; createdAt: number }> = [];
  for (const m of messages) {
    if (m.role === 'user' || m.role === 'assistant') {
      out.push({ id: m.id, role: m.role, text: m.text, createdAt: m.createdAt });
    }
  }
  return out;
}

function mergeOlderMessages(
  older: readonly MobileChatMessage[],
  existing: readonly MobileChatMessage[],
): MobileChatMessage[] {
  const seen = new Set(existing.map((m) => m.id));
  const prefix = older.filter((m) => !seen.has(m.id));
  return [...prefix, ...existing];
}

function isActiveStatus(status: string | undefined): boolean {
  return status === 'running' || status === 'queued' || status === 'preparing';
}

function mapAppState(state: AppStateStatus): MobileAppState {
  if (state === 'active') return 'active';
  if (state === 'inactive') return 'inactive';
  return 'background';
}

function credToProfile(cred: PairedHostCredential, order: number): HostPoolProfile {
  return {
    hostId: cred.hostId,
    alias: cred.hostName || cred.hostId,
    hostPubKey: cred.hostPubKey,
    relayUrl: cred.relayUrl,
    lanHint: cred.lanHint,
    order,
  };
}

export function RemoteAppProvider(props: { children: React.ReactNode }) {
  const pathname = usePathname();
  const pathnameRef = useRef(pathname);
  pathnameRef.current = pathname;

  const testEntryEnabled = useMemo(() => {
    const extra = (Constants.expoConfig?.extra ?? {}) as { appEnv?: string };
    return isMobileTestBuild({
      isDev: typeof __DEV__ === 'boolean' && __DEV__,
      appEnv: extra.appEnv,
    });
  }, []);

  const [bootReady, setBootReady] = useState(false);
  const [hydrationState, setHydrationState] = useState<WorkspaceHydrationState>('empty');
  const [quietStartUntil, setQuietStartUntil] = useState<number>(0);
  // Default to English per TideHand AGENTS.md §6, reading synchronously from MMKV when available.
  const [language, setLanguageState] = useState<MobileLanguage>(() => {
    const syncLang = cacheStorage.getItemSync(LANGUAGE_STORAGE_KEY);
    return syncLang === 'en' || syncLang === 'zh-CN' ? syncLang : 'en';
  });
  const [relayEnv, setRelayEnvState] = useState<RelayEnvironment>('production');
  const [connectionState, setConnectionState] = useState<ConnectionState>({ kind: 'unpaired' });
  const [pairingState, setPairingState] = useState<PairingProgressState>({ phase: 'idle' });
  const [activeHost, setActiveHost] = useState<PairedHostCredential | null>(null);
  const [hostPoolEntries, setHostPoolEntries] = useState<HostPoolEntryState[]>([]);
  const [allPendingAttentions, setAllPendingAttentions] = useState<CrossHostAttentionItem[]>([]);
  const [pushStatus, setPushStatus] = useState<PushRegistrationStatus | null>(null);
  const [gmsAvailable] = useState<boolean>(() => (Platform.OS === 'android' ? isAndroidGmsAvailable() : true));
  const [nonGmsKeepaliveMode, setNonGmsKeepaliveModeState] = useState<NonGmsKeepaliveMode>('auto');
  const [hostSummary, setHostSummary] = useState<HostSummarySnapshot | null>(null);
  const [effectiveAcl, setEffectiveAcl] = useState<EffectiveAclView | null>(null);
  const [hostCapabilities, setHostCapabilities] = useState<ReadonlySet<string>>(() => new Set());
  const [securityEvents, setSecurityEvents] = useState<MobileConnectionSecurityEvent[]>([]);
  const [bots, setBots] = useState<MobileBotSummary[]>([]);
  const [botGroups, setBotGroups] = useState<MobileBotGroup[]>([]);
  const [flowGroups, setFlowGroups] = useState<MobileFlowGroup[]>([]);
  const [sidebarPrefs, setSidebarPrefs] = useState<MobileSidebarPrefs | null>(null);
  const [groupChats, setGroupChats] = useState<MobileGroupChat[]>([]);
  const [groupSessionsByChat, setGroupSessionsByChat] = useState<Record<string, MobileGroupSession[]>>({});
  const [groupMessagesBySession, setGroupMessagesBySession] = useState<Record<string, MobileGroupMessage[]>>({});
  const [conversationsByBot, setConversationsByBot] = useState<Record<string, MobileConversationItem[]>>({});
  const [messagesBySession, setMessagesBySession] = useState<Record<string, MobileChatMessage[]>>({});
  const [hasMoreBySession, setHasMoreBySession] = useState<Record<string, boolean>>({});
  const [activeRuns, setActiveRuns] = useState<Record<string, MobileActiveRunStream>>({});
  const [runTargets, setRunTargets] = useState<Record<string, RunTarget>>({});
  const [queuedBySession, setQueuedBySession] = useState<Record<string, QueuedSessionRun[]>>({});
  const [flows, setFlows] = useState<MobileFlowSummary[]>([]);
  const syncCursorByHostRef = useRef<Map<string, { revision: number; aclVersion: number }>>(new Map());
  const pendingAttentionIdsByHostRef = useRef<Map<string, Set<string>>>(new Map());

  const reconcileAttentionNotifications = useCallback((hostId: string, list: readonly MobileAttentionItem[]) => {
    const nextPending = new Set<string>();
    const explicitlySettled: string[] = [];
    for (const item of list) {
      if (item.status === 'pending') nextPending.add(item.id);
      else explicitlySettled.push(item.id);
    }
    const prevPending = pendingAttentionIdsByHostRef.current.get(hostId);
    const newlySettled = new Set<string>(explicitlySettled);
    if (prevPending) {
      for (const oldId of prevPending) {
        if (!nextPending.has(oldId)) newlySettled.add(oldId);
      }
    }
    pendingAttentionIdsByHostRef.current.set(hostId, nextPending);
    if (newlySettled.size > 0) {
      void dismissDeliveredAttentionNotifications(newlySettled, hostId).catch(() => {});
    }
  }, []);
  const [schedules, setSchedules] = useState<MobileScheduleSummary[]>([]);
  const [attentions, setAttentions] = useState<MobileAttentionItem[]>([]);

  const languageRef = useRef<MobileLanguage>(language);
  languageRef.current = language;
  setCurrentMobileLanguage(language);
  const relayEnvRef = useRef<RelayEnvironment>(relayEnv);
  relayEnvRef.current = relayEnv;
  const relayEnvHydratedRef = useRef(false);
  const botsRef = useRef<MobileBotSummary[]>(bots);
  botsRef.current = bots;
  const conversationsByBotRef = useRef<Record<string, MobileConversationItem[]>>(conversationsByBot);
  conversationsByBotRef.current = conversationsByBot;
  const activeRunsRef = useRef<Record<string, MobileActiveRunStream>>(activeRuns);
  activeRunsRef.current = activeRuns;
  const foregroundCatchUpRef = useRef<(() => void) | null>(null);
  const activeHostRef = useRef<PairedHostCredential | null>(activeHost);
  activeHostRef.current = activeHost;
  const hydrationStateRef = useRef<WorkspaceHydrationState>(hydrationState);
  hydrationStateRef.current = hydrationState;
  const hostSwitchEpochRef = useRef<number>(0);
  const pageRestoreLockRef = useRef<Set<string>>(new Set());
  const deferredPageWritesRef = useRef<Map<string, Array<() => Promise<void>>>>(new Map());

  const appendSecurityEvent = useCallback((hostId: string, route: string, event: string) => {
    setSecurityEvents((prev) => [{ at: Date.now(), hostId, route, event }, ...prev].slice(0, 10));
  }, []);
  const nextBeforeSeqRef = useRef<Record<string, number | undefined>>({});
  const pageEtagBySessionRef = useRef<Map<string, string>>(new Map());
  const probingTimeoutHostsRef = useRef<Set<string>>(new Set());
  const networkKindRef = useRef<MobileNetworkKind>('wifi');
  const poolRef = useRef<ReturnType<typeof createMultiHostPool> | null>(null);
  const credsByHostRef = useRef<Map<string, PairedHostCredential>>(new Map());
  const lanHintsByHostRef = useRef<Map<string, string[]>>(new Map());
  const overlayHintsByHostRef = useRef<Map<string, string[]>>(new Map());
  const lanUpgradeInFlightRef = useRef<Set<string>>(new Set());
  const overlayUpgradeInFlightRef = useRef<Set<string>>(new Set());
  const tryUpgradeLanRef = useRef<((hostId: string) => void) | null>(null);
  const connectionsByHostRef = useRef<Map<string, ConnectedHostSession>>(new Map());
  const attentionCtrlsByHostRef = useRef<Map<string, ReturnType<typeof createAttentionController>>>(new Map());
  const chatCtrlRef = useRef<ReturnType<typeof createBotChatController> | null>(null);
  const flowCtrlRef = useRef<ReturnType<typeof createFlowController> | null>(null);
  const runTargetRef = useRef<Map<string, RunTarget>>(new Map());
  const activeBotSessionRef = useRef<Map<string, string>>(new Map());
  const activeGroupSessionRef = useRef<Map<string, string>>(new Map());
  const groupSessionsByChatRef = useRef<Record<string, MobileGroupSession[]>>({});
  groupSessionsByChatRef.current = groupSessionsByChat;
  const convListSeqByBotRef = useRef<Map<string, number>>(new Map());
  const pairingAbortRef = useRef<AbortController | null>(null);

  // Coalesce high-frequency streaming deltas into 36ms frames so JS/UI threads
  // stay smooth even under rapid token output while settling immediately.
  const streamBatcherRef = useRef<ReturnType<typeof createStreamBatcher<MobileActiveRunStream>> | null>(null);
  if (!streamBatcherRef.current) {
    streamBatcherRef.current = createStreamBatcher<MobileActiveRunStream>((batch) => {
      setActiveRuns((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const [runId, snap] of batch) {
          if (shouldApplyRunSnapshot(prev[runId], snap)) {
            next[runId] = snap;
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }, 36);
  }

  useEffect(() => {
    return () => {
      streamBatcherRef.current?.clear();
      resetAllRemoteStores();
    };
  }, []);

  /** Preserves untouched message row object references via O(1) projection. */
  const setProjectedSessionMessages = useCallback((sessionId: string, incoming: readonly MobileChatMessage[]) => {
    setMessagesBySession((prev) => {
      const existing = prev[sessionId];
      const projected = existing ? projectStreamMessages(existing, incoming) : [...incoming];
      if (existing === projected) return prev;
      return { ...prev, [sessionId]: projected };
    });
  }, []);

  /** Preserves untouched BOT conversation lists so identical reloads never trigger re-renders. */
  const setProjectedBotConversations = useCallback((botId: string, incoming: MobileConversationItem[]) => {
    setConversationsByBot((prev) => {
      const existing = prev[botId];
      if (
        existing &&
        existing.length === incoming.length &&
        existing.every(
          (row, idx) =>
            row.id === incoming[idx]?.id &&
            row.botId === incoming[idx]?.botId &&
            row.title === incoming[idx]?.title &&
            row.updatedAt === incoming[idx]?.updatedAt &&
            row.version === incoming[idx]?.version &&
            row.archived === incoming[idx]?.archived,
        )
      ) {
        return prev;
      }
      return { ...prev, [botId]: incoming };
    });
  }, []);

  /** Preserves untouched group session lists so identical reloads never trigger re-renders. */
  const setProjectedGroupSessions = useCallback((groupChatId: string, incoming: MobileGroupSession[]) => {
    setGroupSessionsByChat((prev) => {
      const existing = prev[groupChatId];
      if (
        existing &&
        existing.length === incoming.length &&
        existing.every(
          (row, idx) =>
            row.id === incoming[idx]?.id &&
            row.groupChatId === incoming[idx]?.groupChatId &&
            row.title === incoming[idx]?.title &&
            row.updatedAt === incoming[idx]?.updatedAt,
        )
      ) {
        return prev;
      }
      return { ...prev, [groupChatId]: incoming };
    });
  }, []);

  /** Preserves untouched group message row object references via O(1) projection. */
  const setProjectedGroupMessages = useCallback((sessionId: string, incoming: readonly MobileGroupMessage[]) => {
    setGroupMessagesBySession((prev) => {
      const existing = prev[sessionId];
      const projected = existing ? projectGroupMessages(existing, incoming) : [...incoming];
      if (existing === projected) return prev;
      return { ...prev, [sessionId]: projected };
    });
  }, []);

  useEffect(() => {
    let mounted = true;
    void Promise.resolve(cacheStorage.getItem(LANGUAGE_STORAGE_KEY))
      .then((raw) => {
        if (!mounted) return;
        if (raw === 'en' || raw === 'zh-CN') {
          setLanguageState(raw);
        }
      })
      .catch(() => {});
    return () => {
      mounted = false;
    };
  }, []);

  const setLanguage = useCallback((next: MobileLanguage) => {
    setLanguageState(next);
    void Promise.resolve(cacheStorage.setItem(LANGUAGE_STORAGE_KEY, next)).catch(() => {});
  }, []);

  const syncPoolView = useCallback(() => {
    const pool = poolRef.current;
    if (!pool) {
      setHostPoolEntries([]);
      setAllPendingAttentions([]);
      setConnectionState({ kind: 'unpaired' });
      return;
    }
    const entries = pool.getSnapshot();
    setHostPoolEntries(entries);
    setAllPendingAttentions(pool.listAggregatedPendingAttention('all'));
    const activeEntry = entries.find((e) => e.profile.hostId === pool.activeHostId);
    setConnectionState(activeEntry?.connectionState ?? { kind: 'unpaired' });
  }, []);

  const registerRunTarget = useCallback((runId: string, target: RunTarget) => {
    runTargetRef.current.set(runId, target);
    setRunTargets((prev) => ({ ...prev, [runId]: target }));
  }, []);

  const clearRunTarget = useCallback((runId: string) => {
    runTargetRef.current.delete(runId);
    setRunTargets((prev) => {
      if (!(runId in prev)) return prev;
      const next = { ...prev };
      delete next[runId];
      return next;
    });
  }, []);

  const reconcileCaughtTerminalRun = useCallback(
    (
      hostId: string,
      rpc: RemoteRpcClient,
      chatCtrl: ReturnType<typeof createBotChatController>,
      flowCtrl: ReturnType<typeof createFlowController> | null,
      runId: string,
      caught: MobileActiveRunStream,
    ) => {
      const target = runTargetRef.current.get(runId);
      if (target?.kind === 'bot') {
        if (caught.status === 'failed' || caught.status === 'interrupted') {
          useRunStreamStore.getState().setSessionFailedRun(target.sessionId, {
            runId,
            status: caught.status,
            error: caught.error || 'EXECUTION_FAILED',
            ...(caught.errorDetail ? { errorDetail: caught.errorDetail } : {}),
            endedAt: caught.endedAt ?? Date.now(),
            ...(caught.reasoningText ? { reasoningText: caught.reasoningText } : {}),
            ...(caught.steps.length > 0 ? { steps: caught.steps } : {}),
            retryable: true,
            source: 'live',
          });
          clearRunTarget(runId);
          void rpc.unsubscribe([`run:${runId}` as RemoteTopic]).catch(() => {});
        } else if (caught.status === 'succeeded') {
          useRunStreamStore.getState().setSessionFailedRun(target.sessionId, null);
          clearRunTarget(runId);
          void rpc.unsubscribe([`run:${runId}` as RemoteTopic]).catch(() => {});
          const prevEtag = pageEtagBySessionRef.current.get(target.sessionId);
          void chatCtrl
            .loadPage(target.botId, target.sessionId, undefined, 30, prevEtag)
            .then((page) => {
              if (activeHostRef.current?.hostId !== hostId) return;
              if (page.etag) pageEtagBySessionRef.current.set(target.sessionId, page.etag);
              if (page.unchanged) return;
              nextBeforeSeqRef.current[target.sessionId] = page.nextBeforeSeq;
              setHasMoreBySession((prev) => ({ ...prev, [target.sessionId]: page.hasMore }));
              setProjectedSessionMessages(target.sessionId, page.messages);
            })
            .catch(() => {});
        } else if (!isRunStatusActive(caught.status)) {
          clearRunTarget(runId);
          void rpc.unsubscribe([`run:${runId}` as RemoteTopic]).catch(() => {});
        }
      } else if (target?.kind === 'flow' && !isRunStatusActive(caught.status)) {
        clearRunTarget(runId);
        void rpc.unsubscribe([`run:${runId}` as RemoteTopic]).catch(() => {});
        if (flowCtrl) {
          void flowCtrl
            .listOverview()
            .then((nextOverview) => {
              if (activeHostRef.current?.hostId !== hostId) return;
              setFlows(nextOverview.flows);
              setSchedules(nextOverview.schedules);
            })
            .catch(() => {});
        }
      } else if (target?.kind === 'group' && !isRunStatusActive(caught.status)) {
        clearRunTarget(runId);
        void rpc.unsubscribe([`run:${runId}` as RemoteTopic]).catch(() => {});
        void rpc
          .invoke<{ items: MobileGroupMessage[] }>('groupChats.messages.page', {
            groupChatId: target.groupChatId,
            groupSessionId: target.groupSessionId,
            limit: 80,
          })
          .then((page) => {
            if (activeHostRef.current?.hostId !== hostId) return;
            if (page?.items) {
              setProjectedGroupMessages(target.groupSessionId, page.items);
            }
          })
          .catch(() => {});
      }
    },
    [clearRunTarget, setProjectedGroupMessages, setProjectedSessionMessages],
  );

  const removeQueuedRun = useCallback((runId: string) => {
    setQueuedBySession((prev) => {
      let changed = false;
      const next: Record<string, QueuedSessionRun[]> = {};
      for (const [sid, list] of Object.entries(prev)) {
        const filtered = list.filter((item) => item.runId !== runId);
        if (filtered.length !== list.length) changed = true;
        if (filtered.length > 0) next[sid] = filtered;
      }
      return changed ? next : prev;
    });
  }, []);

  const clearActiveWorkspaceView = useCallback(() => {
    streamBatcherRef.current?.clear();
    chatCtrlRef.current?.dispose();
    chatCtrlRef.current = null;
    flowCtrlRef.current = null;
    runTargetRef.current.clear();
    activeBotSessionRef.current.clear();
    activeGroupSessionRef.current.clear();
    nextBeforeSeqRef.current = {};
    pageEtagBySessionRef.current.clear();
    setRunTargets({});
    setBots([]);
    setBotGroups([]);
    setFlowGroups([]);
    setSidebarPrefs(null);
    setGroupChats([]);
    setGroupSessionsByChat({});
    setGroupMessagesBySession({});
    setConversationsByBot({});
    setMessagesBySession({});
    setHasMoreBySession({});
    setActiveRuns({});
    setQueuedBySession({});
    useRunStreamStore.getState().clearAllFailedRuns();
    setFlows([]);
    setSchedules([]);
    setAttentions([]);
    useAttentionStore.getState().setActiveHostUnifiedInbox(null);
    setHostSummary(null);
    setEffectiveAcl(null);
    setHostCapabilities(new Set());
    setHydrationState('empty');
    hydrationStateRef.current = 'empty';
    setQuietStartUntil(0);
  }, []);

  const runPageCacheWrite = useCallback((hostId: string, operation: () => Promise<void>) => {
    if (pageRestoreLockRef.current.has(hostId)) {
      const queue = deferredPageWritesRef.current.get(hostId) ?? [];
      if (queue.length < 16) {
        queue.push(operation);
        deferredPageWritesRef.current.set(hostId, queue);
      }
      return;
    }
    void operation().catch(() => {});
  }, []);

  const applyCachedMetaSnapshot = useCallback(
    (
      hostId: string,
      epoch: number,
      cached: NonNullable<Awaited<ReturnType<typeof workspaceCache.readSkeletonFast>>>,
    ) => {
      if (activeHostRef.current?.hostId !== hostId) return;
      if (hostSwitchEpochRef.current !== epoch) return;
      if (hydrationStateRef.current === 'live') return;

      const hydrated = projectMetaSnapshotToMobileState(cached);
      setBots(hydrated.bots);
      setBotGroups(hydrated.botGroups);
      setFlowGroups(hydrated.flowGroups);
      setSidebarPrefs(hydrated.sidebarPrefs);
      setGroupChats(hydrated.groupChats);
      setFlows(hydrated.flows);
      setSchedules(hydrated.schedules);
      if (hydrated.effectiveAcl) setEffectiveAcl(hydrated.effectiveAcl);
      if (hydrated.hostCapabilities.size > 0) setHostCapabilities(hydrated.hostCapabilities);
      if (hydrated.hostSummary) setHostSummary(hydrated.hostSummary);
      if (hydrated.inboxSnapshot) {
        useAttentionStore.getState().syncUnifiedInbox(hostId, hydrated.inboxSnapshot, hostId);
      }
      setHydrationState('cached');
      hydrationStateRef.current = 'cached';
      setQuietStartUntil(Date.now() + QUIET_START_GRACE_MS);
    },
    [],
  );

  const hydrateOfflinePagesLazy = useCallback(async (hostId: string, epoch: number) => {
    pageRestoreLockRef.current.add(hostId);
    try {
      const pages = await workspaceCache.readPages(hostId).catch(() => null);
      if (!pages || activeHostRef.current?.hostId !== hostId || hostSwitchEpochRef.current !== epoch) return;

      if (Object.keys(pages.conversationsByBot).length > 0 || pages.recentSessions.length > 0) {
        setConversationsByBot((prev) => {
          const next = { ...prev };
          for (const [botId, list] of Object.entries(pages.conversationsByBot)) {
            if (!next[botId]?.length && list.length > 0) {
              next[botId] = list.map((c) => ({
                id: c.id,
                botId: c.botId,
                title: c.title,
                updatedAt: c.updatedAt,
                pinned: c.pinned,
                archived: c.archived,
              }));
            }
          }
          for (const snap of pages.recentSessions) {
            if (!next[snap.botId]?.length) {
              next[snap.botId] = [
                {
                  id: snap.sessionId,
                  botId: snap.botId,
                  title: snap.title ?? 'Session',
                  updatedAt: snap.updatedAt,
                },
              ];
            }
          }
          return next;
        });
      }

      if (pages.recentSessions.length > 0) {
        setMessagesBySession((prev) => {
          const next = { ...prev };
          for (const snap of pages.recentSessions) {
            if (!next[snap.sessionId]?.length) {
              next[snap.sessionId] = snap.messages.map((m) => ({
                id: m.id,
                role: m.role,
                text: m.text,
                createdAt: m.createdAt,
              }));
            }
          }
          return next;
        });
      }

      if (pages.recentGroupSessions.length > 0) {
        setGroupSessionsByChat((prev) => {
          const next = { ...prev };
          for (const snap of pages.recentGroupSessions) {
            if (!next[snap.groupChatId]?.length) {
              next[snap.groupChatId] = [
                {
                  id: snap.sessionId,
                  groupChatId: snap.groupChatId,
                  title: snap.title ?? 'Session',
                  updatedAt: snap.updatedAt,
                },
              ];
            }
          }
          return next;
        });
        setGroupMessagesBySession((prev) => {
          const next = { ...prev };
          for (const snap of pages.recentGroupSessions) {
            if (!next[snap.sessionId]?.length) {
              next[snap.sessionId] = snap.messages.map((m) => ({
                id: m.id,
                seq: m.seq,
                sender: m.sender,
                text: m.text,
                createdAt: m.createdAt,
              }));
            }
          }
          return next;
        });
      }
    } finally {
      pageRestoreLockRef.current.delete(hostId);
      const pendingWrites = deferredPageWritesRef.current.get(hostId);
      deferredPageWritesRef.current.delete(hostId);
      if (pendingWrites && pendingWrites.length > 0) {
        for (const op of pendingWrites) {
          void op().catch(() => {});
        }
      }
    }
  }, []);

  const hydrateOfflineSkeleton = useCallback(
    async (hostId: string, epoch: number) => {
      // Hydrate per-host collapsed groups & drafts (sync via MMKV when available).
      const prefsSyncHit = useRosterPrefsStore.getState().hydrateHostSync(hostId);
      const prefsPromise = prefsSyncHit ? Promise.resolve() : useRosterPrefsStore.getState().hydrateHost(hostId);
      const draftsPromise = draftStore.hydrateHost(hostId).catch(() => {});

      // Fast-path synchronous MMKV metadata read (<1ms) before falling back to bounded async read.
      const syncMeta = workspaceCache.readSkeletonFastSync(hostId);
      if (syncMeta) {
        applyCachedMetaSnapshot(hostId, epoch, syncMeta);
        await Promise.race([Promise.all([prefsPromise, draftsPromise]), new Promise<void>((r) => setTimeout(r, 200))]);
        return;
      }

      const metaPromise = workspaceCache.readSkeletonFast(hostId).catch(() => null);
      const cached = await Promise.race([
        metaPromise,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), COLD_START_META_TIMEOUT_MS)),
      ]);
      if (cached) {
        applyCachedMetaSnapshot(hostId, epoch, cached);
      } else {
        // If slow storage finishes before live sync settles, still apply safely.
        void metaPromise.then((late) => {
          if (late) applyCachedMetaSnapshot(hostId, epoch, late);
        });
      }
      await Promise.race([Promise.all([prefsPromise, draftsPromise]), new Promise<void>((r) => setTimeout(r, 250))]);
    },
    [applyCachedMetaSnapshot],
  );

  const getActiveRpc = useCallback((): RemoteRpcClient | null => {
    const hostId = activeHostRef.current?.hostId;
    if (!hostId) return null;
    return connectionsByHostRef.current.get(hostId)?.rpc ?? null;
  }, []);

  const hydrateBotActiveRuns = useCallback(
    (
      botId: string,
      runs: readonly MobileHydratedActiveRun[] | undefined,
      fallbackSessionId?: string,
      rpcOverride?: RemoteRpcClient | null,
    ) => {
      if (!runs || runs.length === 0) return;
      const ctrl = chatCtrlRef.current;
      const rpc = rpcOverride ?? getActiveRpc();
      const topicsToSubscribe: RemoteTopic[] = [];
      const topicsToUnsubscribe: RemoteTopic[] = [];
      const seeded: MobileActiveRunStream[] = [];
      for (const item of runs) {
        const sid = item.sessionId ?? fallbackSessionId;
        if (!item.runId || !sid) continue;
        const snapshot: MobileActiveRunStream = {
          runId: item.runId,
          status: item.status,
          text: item.text,
          reasoningText: item.reasoningText,
          steps: item.steps,
          ...(item.uiBlocks ? { uiBlocks: item.uiBlocks } : {}),
          ...(item.error ? { error: item.error } : {}),
          ...(item.errorDetail ? { errorDetail: item.errorDetail } : {}),
          ...(item.endedAt !== undefined ? { endedAt: item.endedAt } : {}),
          lastSeq: item.lastSeq,
        };
        const merged = ctrl ? ctrl.seedActiveRun(snapshot) : snapshot;
        if (merged.endedAt !== undefined || !isRunStatusActive(merged.status)) {
          clearRunTarget(item.runId);
          topicsToUnsubscribe.push(`run:${item.runId}` as RemoteTopic);
          continue;
        }
        registerRunTarget(item.runId, { kind: 'bot', botId, sessionId: sid });
        seeded.push(merged);
        topicsToSubscribe.push(`run:${item.runId}` as RemoteTopic);
      }
      if (seeded.length > 0) {
        setActiveRuns((prev) => {
          let changed = false;
          const next = { ...prev };
          for (const snap of seeded) {
            const existing = next[snap.runId];
            if (!existing || shouldApplyRunSnapshot(existing, snap)) {
              next[snap.runId] = snap;
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      }
      if (rpc && topicsToUnsubscribe.length > 0) {
        void rpc.unsubscribe(topicsToUnsubscribe).catch(() => {});
      }
      if (rpc && topicsToSubscribe.length > 0) {
        void rpc.subscribe(topicsToSubscribe).catch(() => {});
      }
    },
    [clearRunTarget, getActiveRpc, registerRunTarget],
  );

  /**
   * Binds full BOT/Flow/Attention controllers and reconciles data for the active host.
   */
  const hydrateActiveHostFull = useCallback(
    async (hostId: string, rpc: RemoteRpcClient) => {
      const chatCtrl = createBotChatController(rpc);
      const flowCtrl = createFlowController(rpc);

      chatCtrlRef.current?.dispose();
      chatCtrlRef.current = chatCtrl;
      flowCtrlRef.current = flowCtrl;

      chatCtrl.subscribe((caughtUpRunId) => {
        if (!caughtUpRunId || activeHostRef.current?.hostId !== hostId) return;
        const snap = chatCtrl.getActiveRun(caughtUpRunId);
        if (!snap) return;
        const isSettled = snap.endedAt !== undefined || !isRunStatusActive(snap.status);
        streamBatcherRef.current?.enqueue(caughtUpRunId, snap, isSettled);
      });

      const attCtrl = attentionCtrlsByHostRef.current.get(hostId);
      if (attCtrl) {
        setAttentions(attCtrl.listAll());
      }

      rpc.onTopicEvent((ev) => {
        if (ev.topic === 'attention:inbox' && ev.type === 'inbox.changed') {
          if (rpc.hasNegotiatedCapability('unified-inbox-v1')) {
            void rpc
              .invoke<UnifiedInboxSnapshot>('inbox.snapshot', { includeResolved: true })
              .then((snap) => {
                if (snap) {
                  useAttentionStore.getState().syncUnifiedInbox(hostId, snap, activeHostRef.current?.hostId);
                }
              })
              .catch(() => {});
          }
          return;
        }
        if (activeHostRef.current?.hostId !== hostId) return;
        if (ev.topic === 'host:status' && ev.type === 'acl.updated') {
          const nextAcl = (ev.payload as { effectiveAcl?: EffectiveAclView }).effectiveAcl;
          if (nextAcl && typeof nextAcl === 'object') {
            setEffectiveAcl(nextAcl);
            const allowedBotIds = new Set(Object.keys(nextAcl.botModes ?? {}));
            if (!nextAcl.isOwner) {
              setConversationsByBot((prev) => {
                const pruned: Record<string, MobileConversationItem[]> = {};
                for (const [bid, list] of Object.entries(prev)) {
                  if (allowedBotIds.has(bid)) pruned[bid] = list;
                }
                return pruned;
              });
            }
          }
          void Promise.all([
            chatCtrl.listBots().catch(() => null),
            flowCtrl.listOverview().catch(() => null),
            attCtrl ? attCtrl.sync().catch(() => null) : Promise.resolve(null),
            rpc.invoke<HostSummarySnapshot>('remote.hostSummary', {}).catch(() => null),
          ]).then(([nextBots, nextOverview, nextAtt, nextSummary]) => {
            if (activeHostRef.current?.hostId !== hostId) return;
            if (nextBots !== null) setBots(nextBots);
            if (nextOverview !== null) {
              setFlows(nextOverview.flows);
              setSchedules(nextOverview.schedules);
            }
            if (nextAtt !== null) {
              setAttentions(nextAtt);
              poolRef.current?.updateHostAttentions(hostId, nextAtt);
            }
            if (nextSummary) setHostSummary(nextSummary);
          });
          return;
        }
        if (ev.topic === 'host:status' && ev.type === 'sidebar.changed') {
          void Promise.all([
            rpc.invoke<MobileBotGroup[]>('botGroups.list', {}).catch(() => null),
            rpc.invoke<MobileSidebarPrefs>('sidebarPrefs.get', {}).catch(() => null),
            chatCtrl.listBots().catch(() => null),
            rpc.invoke<MobileGroupChat[]>('groupChats.list', {}).catch(() => null),
            rpc.hasNegotiatedCapability('flow-groups-v1')
              ? rpc.invoke<MobileFlowGroup[]>('flowGroups.list', {}).catch(() => null)
              : Promise.resolve(null),
            flowCtrl.listOverview().catch(() => null),
          ]).then(([nextGroups, nextPrefs, nextBots, nextGroupChats, nextFlowGroups, nextOverview]) => {
            if (activeHostRef.current?.hostId !== hostId) return;
            if (Array.isArray(nextGroups)) setBotGroups(nextGroups);
            if (nextPrefs) setSidebarPrefs(nextPrefs);
            if (nextBots !== null) setBots(nextBots);
            if (Array.isArray(nextGroupChats)) setGroupChats(nextGroupChats);
            if (Array.isArray(nextFlowGroups)) setFlowGroups(nextFlowGroups);
            if (nextOverview) {
              setFlows(nextOverview.flows);
              setSchedules(nextOverview.schedules);
            }
          });
          return;
        }
        if (ev.topic.startsWith('bot:') && ev.type === 'sessions.changed') {
          const payloadBotId =
            typeof ev.payload.botId === 'string' && ev.payload.botId
              ? ev.payload.botId
              : (ev.topic.split(':')[1] ?? '');
          if (!payloadBotId) return;
          const payloadSessionIds = Array.isArray(ev.payload.sessionIds)
            ? ev.payload.sessionIds.filter((s): s is string => typeof s === 'string' && s.length > 0)
            : [];
          const trackedSid = activeBotSessionRef.current.get(payloadBotId);
          const sessionIdsToReload = new Set<string>(payloadSessionIds);
          if (trackedSid) sessionIdsToReload.add(trackedSid);

          void rpc
            .invoke<MobileConversationItem[]>('conversations.list', { botId: payloadBotId })
            .then((nextSessions) => {
              if (activeHostRef.current?.hostId !== hostId) return;
              const list = Array.isArray(nextSessions) ? nextSessions : [];
              setProjectedBotConversations(payloadBotId, list);
              if (sessionIdsToReload.size === 0 && list[0]) {
                sessionIdsToReload.add(list[0].id);
              }
              const activeBySession = useRunStreamStore.getState().activeRunsBySession;
              for (const sid of sessionIdsToReload) {
                const sessionMeta = list.find((s) => s.id === sid);
                const runtimeState = sessionMeta?.runtimeSummary?.state;
                const looksRunning = runtimeState === 'running' || runtimeState === 'awaiting';
                if (looksRunning && !isRunStatusActive(activeBySession[sid]?.status)) {
                  void chatCtrl
                    .openBot(payloadBotId, sid)
                    .then((opened) => {
                      if (activeHostRef.current?.hostId !== hostId) return;
                      if (opened.activeRuns?.length) {
                        hydrateBotActiveRuns(payloadBotId, opened.activeRuns, sid, rpc);
                      }
                      if (opened.latestFailedRun !== undefined) {
                        useRunStreamStore.getState().setSessionFailedRun(sid, opened.latestFailedRun);
                      }
                      if (opened.page) {
                        if (opened.page.etag) pageEtagBySessionRef.current.set(sid, opened.page.etag);
                        nextBeforeSeqRef.current[sid] = opened.page.nextBeforeSeq;
                        setHasMoreBySession((prev) => ({ ...prev, [sid]: opened.page!.hasMore }));
                        setProjectedSessionMessages(sid, opened.page.messages);
                        runPageCacheWrite(hostId, () =>
                          workspaceCache.saveSessionSnapshot(hostId, {
                            botId: payloadBotId,
                            sessionId: sid,
                            title: sessionMeta?.title,
                            lastSeq: opened.page!.messages.at(-1)?.seq ?? 0,
                            updatedAt: Date.now(),
                            messages: toCacheableMessages(opened.page!.messages),
                          }),
                        );
                      }
                    })
                    .catch(() => {});
                  continue;
                }
                const prevEtag = pageEtagBySessionRef.current.get(sid);
                void chatCtrl
                  .loadPage(payloadBotId, sid, undefined, 30, prevEtag)
                  .then((page) => {
                    if (activeHostRef.current?.hostId !== hostId) return;
                    if (page.etag) pageEtagBySessionRef.current.set(sid, page.etag);
                    if (page.unchanged) return;
                    nextBeforeSeqRef.current[sid] = page.nextBeforeSeq;
                    setHasMoreBySession((prev) => ({ ...prev, [sid]: page.hasMore }));
                    setProjectedSessionMessages(sid, page.messages);
                    runPageCacheWrite(hostId, () =>
                      workspaceCache.saveSessionSnapshot(hostId, {
                        botId: payloadBotId,
                        sessionId: sid,
                        title: sessionMeta?.title,
                        lastSeq: page.messages.at(-1)?.seq ?? 0,
                        updatedAt: Date.now(),
                        messages: toCacheableMessages(page.messages),
                      }),
                    );
                  })
                  .catch(() => {});
              }
            })
            .catch(() => {});
          return;
        }
        if (ev.topic.startsWith('group:') && ev.type === 'group.sessions.changed') {
          const payloadGroupId =
            typeof ev.payload.groupChatId === 'string' && ev.payload.groupChatId
              ? ev.payload.groupChatId
              : (ev.topic.split(':')[1] ?? '');
          if (!payloadGroupId) return;
          const payloadSessionIds = Array.isArray(ev.payload.sessionIds)
            ? ev.payload.sessionIds.filter((s): s is string => typeof s === 'string' && s.length > 0)
            : [];
          const trackedSid = activeGroupSessionRef.current.get(payloadGroupId);
          const sessionIdsToReload = new Set<string>(payloadSessionIds);
          if (trackedSid) sessionIdsToReload.add(trackedSid);

          void Promise.all([
            rpc.invoke<MobileGroupChat[]>('groupChats.list', {}).catch(() => null),
            rpc
              .invoke<MobileGroupSession[]>('groupChats.sessions.list', { groupChatId: payloadGroupId })
              .catch(() => null),
          ]).then(([nextGroupChats, nextSessions]) => {
            if (activeHostRef.current?.hostId !== hostId) return;
            if (Array.isArray(nextGroupChats)) setGroupChats(nextGroupChats);
            if (Array.isArray(nextSessions)) {
              setProjectedGroupSessions(payloadGroupId, nextSessions);
              if (sessionIdsToReload.size === 0 && nextSessions[0]) {
                sessionIdsToReload.add(nextSessions[0].id);
              }
            }
            for (const sid of sessionIdsToReload) {
              void rpc
                .invoke<{ items: MobileGroupMessage[] }>('groupChats.messages.page', {
                  groupChatId: payloadGroupId,
                  groupSessionId: sid,
                  limit: 80,
                })
                .then((page) => {
                  if (activeHostRef.current?.hostId !== hostId) return;
                  if (page?.items) {
                    setProjectedGroupMessages(sid, page.items);
                    const matchedSession = nextSessions?.find((s) => s.id === sid);
                    runPageCacheWrite(hostId, () =>
                      workspaceCache.saveGroupSessionSnapshot(hostId, {
                        groupChatId: payloadGroupId,
                        sessionId: sid,
                        title: matchedSession?.title,
                        updatedAt: Date.now(),
                        messages: toCacheableGroupMessages(page.items),
                      }),
                    );
                  }
                })
                .catch(() => {});
            }
          });
          return;
        }
        if (ev.topic === 'flows:overview') {
          void flowCtrl
            .listOverview()
            .then((overview) => {
              setFlows(overview.flows);
              setSchedules(overview.schedules);
            })
            .catch(() => {});
          return;
        }
        if (!ev.topic.startsWith('run:')) return;
        const runId = ev.topic.slice(4);
        const snap = chatCtrl.getActiveRun(runId);
        const isSettledEvent = ev.type === 'settled' || ev.type === 'run.settled';
        if (snap) {
          streamBatcherRef.current?.enqueue(runId, snap, isSettledEvent);
        }
        if (isSettledEvent) {
          removeQueuedRun(runId);
          void rpc.unsubscribe([`run:${runId}` as RemoteTopic]).catch(() => {});
          const target = runTargetRef.current.get(runId);
          if (target) {
            if (target.kind === 'bot') {
              const settledStatus =
                typeof ev.payload.status === 'string' ? ev.payload.status : (snap?.status ?? 'succeeded');
              if (settledStatus === 'failed' || settledStatus === 'interrupted') {
                const errCode =
                  typeof ev.payload.error === 'string' && ev.payload.error.trim()
                    ? ev.payload.error.trim()
                    : snap?.error || 'EXECUTION_FAILED';
                const errDetail =
                  ev.payload.errorDetail &&
                  typeof ev.payload.errorDetail === 'object' &&
                  !Array.isArray(ev.payload.errorDetail)
                    ? (ev.payload.errorDetail as Record<string, unknown>)
                    : snap?.errorDetail;
                useRunStreamStore.getState().setSessionFailedRun(target.sessionId, {
                  runId,
                  status: settledStatus,
                  error: errCode,
                  ...(errDetail ? { errorDetail: errDetail } : {}),
                  endedAt: snap?.endedAt ?? Date.now(),
                  ...(snap?.reasoningText ? { reasoningText: snap.reasoningText } : {}),
                  ...(snap?.steps?.length ? { steps: snap.steps } : {}),
                  retryable: true,
                  source: 'live',
                });
              } else if (settledStatus === 'succeeded') {
                useRunStreamStore.getState().setSessionFailedRun(target.sessionId, null);
              }
            }
            clearRunTarget(runId);
            if (target.kind === 'bot') {
              const prevEtag = pageEtagBySessionRef.current.get(target.sessionId);
              void chatCtrl
                .loadPage(target.botId, target.sessionId, undefined, 30, prevEtag)
                .then((page) => {
                  if (page.etag) pageEtagBySessionRef.current.set(target.sessionId, page.etag);
                  if (page.unchanged) return;
                  nextBeforeSeqRef.current[target.sessionId] = page.nextBeforeSeq;
                  setHasMoreBySession((prev) => ({ ...prev, [target.sessionId]: page.hasMore }));
                  setProjectedSessionMessages(target.sessionId, page.messages);
                  runPageCacheWrite(hostId, () =>
                    workspaceCache.saveSessionSnapshot(hostId, {
                      botId: target.botId,
                      sessionId: target.sessionId,
                      lastSeq: snap?.lastSeq ?? 0,
                      updatedAt: Date.now(),
                      messages: toCacheableMessages(page.messages),
                    }),
                  );
                })
                .catch(() => {});
            } else if (target.kind === 'group') {
              void rpc
                .invoke<{ items: MobileGroupMessage[] }>('groupChats.messages.page', {
                  groupChatId: target.groupChatId,
                  groupSessionId: target.groupSessionId,
                  limit: 80,
                })
                .then((page) => {
                  if (activeHostRef.current?.hostId !== hostId) return;
                  if (page?.items) {
                    setProjectedGroupMessages(target.groupSessionId, page.items);
                    runPageCacheWrite(hostId, () =>
                      workspaceCache.saveGroupSessionSnapshot(hostId, {
                        groupChatId: target.groupChatId,
                        sessionId: target.groupSessionId,
                        updatedAt: Date.now(),
                        messages: toCacheableGroupMessages(page.items),
                      }),
                    );
                  }
                })
                .catch(() => {});
            } else {
              void flowCtrl
                .listOverview()
                .then((overview) => {
                  setFlows(overview.flows);
                  setSchedules(overview.schedules);
                })
                .catch(() => {});
            }
          }
          void rpc
            .invoke<HostSummarySnapshot>('remote.hostSummary', {})
            .then((sum) => setHostSummary(sum))
            .catch(() => {});
        }
      });

      // Capture in-flight run cursors so reconnects catch up missed delta events via `afterSeq` (M15 P0-3).
      const activeRunCursors = new Map<string, number>();
      for (const [runId, stream] of Object.entries(activeRunsRef.current)) {
        if (isActiveStatus(stream.status) || runTargetRef.current.has(runId)) {
          activeRunCursors.set(runId, stream.lastSeq ?? 0);
        }
      }
      const initialTopics = [
        'host:status' as const,
        'attention:inbox' as const,
        'flows:overview' as const,
        ...[...activeRunCursors.keys()].map((id) => `run:${id}` as const),
      ];

      let summary: HostSummarySnapshot | null = null;
      let attList: MobileAttentionItem[] | null = null;
      let botList: MobileBotSummary[] | null = null;
      let groupList: MobileBotGroup[] | null = null;
      let flowGroupList: MobileFlowGroup[] | null = null;
      let prefsRes: MobileSidebarPrefs | null = null;
      let groupChatList: MobileGroupChat[] | null = null;
      let overview: { flows: MobileFlowSummary[]; schedules: MobileScheduleSummary[] } | null = null;

      // Round 1: pipeline topic subscription + `remote.syncSnapshot` (1 compressed RTT instead of 7 serial RPCs).
      const syncPromise = rpc.hasNegotiatedCapability('sync-v1')
        ? rpc
            .invoke<{
              unchanged?: boolean;
              revision?: number;
              aclVersion?: number;
              hostSummary?: HostSummarySnapshot;
              bots?: MobileBotSummary[];
              botGroups?: MobileBotGroup[];
              flowGroups?: MobileFlowGroup[];
              sidebarPrefs?: MobileSidebarPrefs;
              groupChats?: MobileGroupChat[];
              flows?: MobileFlowSummary[];
              schedules?: MobileScheduleSummary[];
              attentions?: MobileAttentionItem[];
              inboxSnapshot?: UnifiedInboxSnapshot;
            }>('remote.syncSnapshot', { sinceRevision: 0, sinceAclVersion: -1 })
            .catch(() => null)
        : Promise.resolve(null);

      const [, snapshot] = await Promise.all([rpc.subscribe(initialTopics).catch(() => {}), syncPromise]);

      if (snapshot && snapshot.unchanged !== true && typeof snapshot.revision === 'number') {
        syncCursorByHostRef.current.set(hostId, {
          revision: snapshot.revision,
          aclVersion: typeof snapshot.aclVersion === 'number' ? snapshot.aclVersion : 0,
        });
        summary = snapshot.hostSummary ?? null;
        botList = Array.isArray(snapshot.bots) ? snapshot.bots : null;
        groupList = Array.isArray(snapshot.botGroups) ? snapshot.botGroups : null;
        flowGroupList = Array.isArray(snapshot.flowGroups) ? snapshot.flowGroups : null;
        prefsRes = snapshot.sidebarPrefs ?? null;
        groupChatList = Array.isArray(snapshot.groupChats) ? snapshot.groupChats : null;
        overview = {
          flows: Array.isArray(snapshot.flows) ? normalizeMobileFlowList(snapshot.flows) : [],
          schedules: snapshot.schedules !== undefined ? normalizeScheduleList(snapshot.schedules) : [],
        };
        if (Array.isArray(snapshot.attentions)) {
          attList = attCtrl ? attCtrl.hydrate(snapshot.attentions) : snapshot.attentions;
        }
        if (snapshot.inboxSnapshot && typeof snapshot.inboxSnapshot === 'object') {
          useAttentionStore.getState().syncUnifiedInbox(hostId, snapshot.inboxSnapshot, activeHostRef.current?.hostId);
        } else {
          useAttentionStore.getState().syncUnifiedInbox(hostId, null, activeHostRef.current?.hostId);
        }
      } else {
        // Legacy host fallback without `sync-v1`: run lists in parallel in a single round.
        const [reconciled, legacyBots, legacyOverview, legacyGroups, legacyPrefs, legacyGroupChats] = await Promise.all(
          [
            reconcileReconnectedHost({
              rpc,
              activeRunCursors,
              onRunEvents: () => {},
            }).catch(() => null),
            chatCtrl.listBots().catch(() => null),
            flowCtrl.listOverview().catch(() => null),
            rpc.invoke<MobileBotGroup[]>('botGroups.list', {}).catch(() => null),
            rpc.invoke<MobileSidebarPrefs>('sidebarPrefs.get', {}).catch(() => null),
            rpc.invoke<MobileGroupChat[]>('groupChats.list', {}).catch(() => null),
          ],
        );
        summary = (reconciled?.hostSummary as HostSummarySnapshot | null) ?? null;
        botList = legacyBots;
        overview = legacyOverview;
        groupList = legacyGroups;
        prefsRes = legacyPrefs;
        groupChatList = legacyGroupChats;
        if (reconciled?.pendingAttentions) {
          const items = reconciled.pendingAttentions as unknown as MobileAttentionItem[];
          attList = attCtrl ? attCtrl.hydrate(items) : items;
        } else if (attCtrl) {
          attList = await attCtrl.sync().catch(() => null);
        }
      }

      if (activeRunCursors.size > 0 && activeHostRef.current?.hostId === hostId) {
        await Promise.all(
          [...activeRunCursors.keys()].map(async (runId) => {
            try {
              const caught = await chatCtrl.catchUpRun(runId);
              if (caught && activeHostRef.current?.hostId === hostId) {
                streamBatcherRef.current?.delete(runId);
                setActiveRuns((prev) =>
                  shouldApplyRunSnapshot(prev[runId], caught) ? { ...prev, [runId]: caught } : prev,
                );
                reconcileCaughtTerminalRun(hostId, rpc, chatCtrl, flowCtrl, runId, caught);
              }
            } catch {
              // Run may already have settled on host; conversation refresh will display final output.
            }
          }),
        );
      }

      if (activeHostRef.current?.hostId !== hostId) return;

      const hasFreshSnapshot =
        Boolean(snapshot && snapshot.unchanged !== true && typeof snapshot.revision === 'number') ||
        summary !== null ||
        botList !== null ||
        attList !== null ||
        overview !== null ||
        Array.isArray(groupList) ||
        Array.isArray(flowGroupList) ||
        prefsRes !== null ||
        Array.isArray(groupChatList);
      if (!hasFreshSnapshot) {
        // Every hydration RPC failed (e.g. instant disconnect after handshake): keep cached
        // state intact without falsely flipping to `live` or overwriting disk cache with empties.
        return;
      }

      if (summary) setHostSummary(summary);
      if (attList !== null) {
        reconcileAttentionNotifications(hostId, attList);
        setAttentions(attList);
        poolRef.current?.updateHostAttentions(hostId, attList);
      }
      if (botList !== null) setBots(botList);
      if (Array.isArray(groupList)) setBotGroups(groupList);
      if (Array.isArray(flowGroupList)) setFlowGroups(flowGroupList);
      if (prefsRes) setSidebarPrefs(prefsRes);
      if (Array.isArray(groupChatList)) setGroupChats(groupChatList);
      if (overview !== null) {
        setFlows(overview.flows);
        setSchedules(overview.schedules);
      }
      setHydrationState('live');
      hydrationStateRef.current = 'live';
      setQuietStartUntil(0);

      useRosterPrefsStore
        .getState()
        .pruneGroups(
          hostId,
          Array.isArray(groupList) ? groupList.map((g) => g.id) : undefined,
          Array.isArray(flowGroupList) ? flowGroupList.map((g) => g.id) : undefined,
        );

      const { platform } = resolveMobileDeviceIdentity();
      void registerHostSealedPush({
        hostId,
        platform,
        rpc,
        secrets: secretStorage,
        resolveNativeToken: resolveNativePushToken,
        nativeSealSync: nativePushSealBridge,
      })
        .then((res) => {
          if (activeHostRef.current?.hostId === hostId) setPushStatus(res);
        })
        .catch(() => {});

      const immediatePatch = buildWorkspaceMetaPatch({
        bots: botList ?? useRosterStore.getState().bots,
        botGroups: Array.isArray(groupList) ? groupList : useRosterStore.getState().botGroups,
        flowGroups: Array.isArray(flowGroupList) ? flowGroupList : useFlowStore.getState().flowGroups,
        sidebarPrefs: prefsRes ?? useRosterStore.getState().sidebarPrefs,
        groupChats: Array.isArray(groupChatList) ? groupChatList : useRosterStore.getState().groupChats,
        flows: overview ? overview.flows : useFlowStore.getState().flows,
        schedules: overview ? overview.schedules : useFlowStore.getState().schedules,
        effectiveAcl: useHostSessionStore.getState().effectiveAcl,
        hostCapabilities: useHostSessionStore.getState().hostCapabilities,
        hostSummary: summary ?? useHostSessionStore.getState().hostSummary,
        inboxSnapshot: useAttentionStore.getState().unifiedInboxByHost[hostId] ?? null,
        language: languageRef.current,
      });
      void workspaceCache
        .saveSkeleton(hostId, immediatePatch)
        .then((saved) => {
          if (saved) metaPersister.recordSaved(hostId, immediatePatch);
        })
        .catch(() => {});

      // Round 2: open initial BOT in a single composite RPC (`conversations.openBot`).
      if (botList?.[0]) {
        const firstBotId = botList[0].id;
        const opened = await chatCtrl.openBot(firstBotId).catch(() => ({
          sessions: [] as MobileConversationItem[],
          activeSessionId: undefined,
          activeRuns: undefined,
          page: undefined,
        }));
        if (activeHostRef.current?.hostId !== hostId) return;
        setConversationsByBot((prev) => ({ ...prev, [firstBotId]: opened.sessions }));
        if (opened.sessions.length > 0) {
          runPageCacheWrite(hostId, () =>
            workspaceCache.saveBotConversations(hostId, {
              [firstBotId]: toCacheableConversations(firstBotId, opened.sessions),
            }),
          );
        }
        if (opened.activeSessionId) {
          activeBotSessionRef.current.set(firstBotId, opened.activeSessionId);
        }
        if (opened.activeRuns?.length) {
          hydrateBotActiveRuns(firstBotId, opened.activeRuns, opened.activeSessionId, rpc);
        }
        if (opened.activeSessionId && opened.page) {
          const sid = opened.activeSessionId;
          const activeConv = opened.sessions.find((c) => c.id === sid);
          if (opened.page.etag) pageEtagBySessionRef.current.set(sid, opened.page.etag);
          nextBeforeSeqRef.current[sid] = opened.page.nextBeforeSeq;
          setHasMoreBySession((prev) => ({ ...prev, [sid]: opened.page!.hasMore }));
          setProjectedSessionMessages(sid, opened.page.messages);
          runPageCacheWrite(hostId, () =>
            workspaceCache.saveSessionSnapshot(hostId, {
              botId: firstBotId,
              sessionId: sid,
              title: activeConv?.title,
              lastSeq: opened.page!.messages.at(-1)?.seq ?? 0,
              updatedAt: Date.now(),
              messages: toCacheableMessages(opened.page!.messages),
            }),
          );
        }
      }
    },
    [clearRunTarget, hydrateBotActiveRuns, reconcileCaughtTerminalRun, removeQueuedRun, runPageCacheWrite],
  );

  const rebuildMultiHostPool = useCallback(
    async (preferredHostId?: string) => {
      poolRef.current?.stopAll();
      for (const conn of connectionsByHostRef.current.values()) {
        conn.close(1000, 'pool_restart');
      }
      connectionsByHostRef.current.clear();
      for (const att of attentionCtrlsByHostRef.current.values()) {
        att.dispose();
      }
      attentionCtrlsByHostRef.current.clear();

      if (!relayEnvHydratedRef.current) {
        const persistedEnv = await loadMobileTestRelayEnv(cacheStorage, testEntryEnabled);
        relayEnvHydratedRef.current = true;
        relayEnvRef.current = persistedEnv;
        setRelayEnvState(persistedEnv);
      }

      const hostsPromise = hostManager.listHosts().catch(() => []);
      // Start OS network state lookup in parallel with SecureStore/MMKV boot reads so cold start never stalls 400ms.
      const networkReadyPromise = Promise.race([
        Network.getNetworkStateAsync()
          .then((netState) => {
            networkKindRef.current = mapNetworkState(netState);
          })
          .catch(() => {}),
        new Promise<void>((resolve) => setTimeout(resolve, 400)),
      ]);

      const hosts = await hostsPromise;
      credsByHostRef.current.clear();
      for (const h of hosts) credsByHostRef.current.set(h.hostId, h);

      if (hosts.length === 0) {
        poolRef.current = null;
        setActiveHost(null);
        clearActiveWorkspaceView();
        syncPoolView();
        setBootReady(true);
        return;
      }

      // Clean up any orphaned cache entries (meta/pages, collapse prefs, drafts) left behind by hosts no longer paired.
      const validHostIds = hosts.map((h) => h.hostId);
      void workspaceCache.retainHosts(validHostIds).catch(() => {});
      void useRosterPrefsStore
        .getState()
        .retainHosts(validHostIds)
        .catch(() => {});
      void draftStore.retainHosts(validHostIds).catch(() => {});

      const storedActive = await hostManager.getActiveHost().catch(() => null);
      const targetCred =
        (preferredHostId ? credsByHostRef.current.get(preferredHostId) : undefined) ?? storedActive ?? hosts[0]!;

      await hostManager.switchActiveHost(targetCred.hostId).catch(() => {});
      hostSwitchEpochRef.current += 1;
      const bootEpoch = hostSwitchEpochRef.current;
      setActiveHost(targetCred);
      activeHostRef.current = targetCred;
      // Hydrate fast workspace metadata (groups, BOTs, Flows, pins, ACL, Inbox) before flipping `bootReady`.
      await Promise.all([hydrateOfflineSkeleton(targetCred.hostId, bootEpoch), networkReadyPromise]);
      setBootReady(true);
      // Lazily restore heavier conversation & group message pages in the background without blocking first frame.
      void hydrateOfflinePagesLazy(targetCred.hostId, bootEpoch);

      const attachConnectedSession = async (
        poolInstance: ReturnType<typeof createMultiHostPool>,
        profile: HostPoolProfile,
        conn: ConnectedHostSession,
        mode: 'full' | 'presence',
      ): Promise<HostPoolConnectionHandle> => {
        const cred = credsByHostRef.current.get(profile.hostId);
        connectionsByHostRef.current.set(profile.hostId, conn);

        // Sync fresh LAN endpoints advertised inside encrypted `session.ready` (P7).
        const freshLanHints = (
          conn.ready.lanHints?.length ? conn.ready.lanHints : conn.ready.lanHint ? [conn.ready.lanHint] : []
        ).filter((h) => typeof h === 'string' && h.trim().length > 0);
        if (freshLanHints.length > 0) {
          lanHintsByHostRef.current.set(profile.hostId, freshLanHints);
          poolInstance.updateHostLanHint(profile.hostId, freshLanHints[0]!);
          if (cred && cred.lanHint !== freshLanHints[0]) {
            void hostManager
              .updateHostLanHint(cred.hostId, freshLanHints[0]!)
              .then((updated) => {
                if (!updated) return;
                credsByHostRef.current.set(cred.hostId, updated);
                if (activeHostRef.current?.hostId === cred.hostId) setActiveHost(updated);
              })
              .catch(() => {});
          }
        }

        // Sync owner-scoped virtual LAN / overlay endpoints advertised inside encrypted `session.ready` (M02 §11).
        const freshOverlayHints = (conn.ready.overlayHints ?? []).filter(
          (h) => typeof h === 'string' && h.trim().length > 0,
        );
        if (freshOverlayHints.length > 0) {
          overlayHintsByHostRef.current.set(profile.hostId, freshOverlayHints);
          poolInstance.updateHostOverlayHints(profile.hostId, freshOverlayHints);
          if (cred) {
            void hostManager
              .updateHostOverlayHints(cred.hostId, freshOverlayHints)
              .then((updated) => {
                if (!updated) return;
                credsByHostRef.current.set(cred.hostId, updated);
                if (activeHostRef.current?.hostId === cred.hostId) setActiveHost(updated);
              })
              .catch(() => {});
          }
        } else if (conn.ready.effectiveAcl && !conn.ready.effectiveAcl.isOwner) {
          overlayHintsByHostRef.current.delete(profile.hostId);
        }

        if (
          cred &&
          conn.ready.hostName &&
          conn.ready.hostName !== cred.hostName &&
          (!cred.hostName ||
            cred.hostName === cred.hostId ||
            cred.hostName === 'TideHand Mac' ||
            cred.hostName === 'TideHand Host' ||
            /^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?$/.test(cred.hostName.trim()))
        ) {
          const renamed = await hostManager.renameHost(cred.hostId, conn.ready.hostName).catch(() => null);
          if (renamed) {
            credsByHostRef.current.set(cred.hostId, renamed);
            profile.alias = renamed.hostName;
            if (activeHostRef.current?.hostId === cred.hostId) setActiveHost(renamed);
            syncPoolView();
          }
        }

        // Every online host maintains lightweight attention listener for presence badges & cross-host inbox.
        attentionCtrlsByHostRef.current.get(profile.hostId)?.dispose();
        const attCtrl = createAttentionController(conn.rpc);
        attentionCtrlsByHostRef.current.set(profile.hostId, attCtrl);
        attCtrl.subscribe(() => {
          const all = attCtrl.listAll();
          reconcileAttentionNotifications(profile.hostId, all);
          poolInstance.updateHostAttentions(profile.hostId, all);
          if (activeHostRef.current?.hostId === profile.hostId) {
            setAttentions(all);
          }
        });

        let currentMode: 'full' | 'presence' = mode;
        if (currentMode === 'full') {
          setEffectiveAcl(conn.ready.effectiveAcl ?? null);
          setHostCapabilities(new Set(conn.ready.capabilities ?? []));
          // Full mode subscribes & hydrates via `remote.syncSnapshot` in parallel without redundant presence RPCs.
          void hydrateActiveHostFull(profile.hostId, conn.rpc);
        } else {
          const [, attList] = await Promise.all([
            conn.rpc.subscribe(['host:status', 'attention:inbox']).catch(() => {}),
            conn.rpc.invoke<MobileAttentionItem[]>('attention.list', {}).catch(() => [] as MobileAttentionItem[]),
          ]);
          attCtrl.hydrate(attList);
          reconcileAttentionNotifications(profile.hostId, attList);
          poolInstance.updateHostAttentions(profile.hostId, attList);
        }

        const handle: HostPoolConnectionHandle = {
          get mode() {
            return currentMode;
          },
          route: conn.route,
          endpoint: conn.endpoint,
          probeAlive: (timeoutMs) => conn.probeAlive(timeoutMs),
          async promoteToFull() {
            currentMode = 'full';
            setEffectiveAcl(conn.ready.effectiveAcl ?? null);
            setHostCapabilities(new Set(conn.ready.capabilities ?? []));
            await hydrateActiveHostFull(profile.hostId, conn.rpc);
          },
          async demoteToPresence() {
            currentMode = 'presence';
          },
          close(reason) {
            conn.close(1000, reason ?? 'pool_close');
          },
        };
        appendSecurityEvent(profile.hostId, conn.route, `connected:${mode}`);
        return handle;
      };

      const probeHostResponsivenessAfterTimeout = (hostId: string, connRef: ConnectedHostSession) => {
        if (connectionsByHostRef.current.get(hostId) !== connRef || probingTimeoutHostsRef.current.has(hostId)) {
          return;
        }
        probingTimeoutHostsRef.current.add(hostId);
        // Single-flight 5s liveness probe on RPC_TIMEOUT: tears down half-open Relay sockets fast.
        void connRef.rpc
          .invoke('remote.hostSummary', {}, 5_000)
          .catch(() => {
            if (connectionsByHostRef.current.get(hostId) === connRef) {
              appendSecurityEvent(hostId, connRef.route, 'rpc_timeout_probe_failed');
              connRef.close(1001, 'rpc_timeout_recovery');
            }
          })
          .finally(() => {
            probingTimeoutHostsRef.current.delete(hostId);
          });
      };

      const tryUpgradeRelayToLan = async (poolInstance: ReturnType<typeof createMultiHostPool>, hostId: string) => {
        if (poolRef.current !== poolInstance) return;
        if (networkKindRef.current !== 'wifi') return;
        if (lanUpgradeInFlightRef.current.has(hostId)) return;
        const currentConn = connectionsByHostRef.current.get(hostId);
        if (currentConn?.route !== 'relay') return;
        const cred = credsByHostRef.current.get(hostId);
        if (!cred) return;
        const dynamicLanHints = lanHintsByHostRef.current.get(hostId);
        const entry = poolInstance.getSnapshot().find((e) => e.profile.hostId === hostId);
        if (!entry) return;
        const primaryHint = dynamicLanHints?.[0] ?? entry.profile.dynamicLanHint ?? cred.lanHint;
        if (!primaryHint) return;

        lanUpgradeInFlightRef.current.add(hostId);
        try {
          const effectiveCred: PairedHostCredential = {
            ...cred,
            relayUrl: resolveMobileEffectiveRelayUrl(cred.relayUrl, testEntryEnabled, relayEnvRef.current),
          };
          let lanConnRef: ConnectedHostSession | undefined;
          const lanConn = await connectPairedHost({
            cred: effectiveCred,
            dynamicLanHint: primaryHint,
            dynamicLanHints,
            networkKind: 'wifi',
            forceLanOnly: true,
            lanTimeoutMs: 1_500,
            appVersion: '0.1.0',
            capabilities: MOBILE_REMOTE_CAPABILITIES,
            onRpcTimeout: () => {
              if (lanConnRef) probeHostResponsivenessAfterTimeout(hostId, lanConnRef);
            },
            onClosed: (code, reason) => {
              if (connectionsByHostRef.current.get(hostId) === lanConn) {
                connectionsByHostRef.current.delete(hostId);
                poolInstance.reportHostClosed(hostId, code, reason);
              }
            },
          });
          lanConnRef = lanConn;
          if (poolRef.current !== poolInstance || connectionsByHostRef.current.get(hostId) !== currentConn) {
            lanConn.close(1000, 'upgrade_superseded');
            return;
          }
          const mode: 'full' | 'presence' = poolInstance.activeHostId === hostId ? 'full' : 'presence';
          const upgradedHandle = await attachConnectedSession(poolInstance, entry.profile, lanConn, mode);
          poolInstance.replaceHostHandle(hostId, upgradedHandle);
          syncPoolView();
        } catch {
          // LAN still unreachable (e.g. different subnet or iOS Local Network denied) — stay smoothly on relay.
        } finally {
          lanUpgradeInFlightRef.current.delete(hostId);
        }
      };

      const tryUpgradeRelayToOverlay = async (poolInstance: ReturnType<typeof createMultiHostPool>, hostId: string) => {
        if (poolRef.current !== poolInstance) return;
        if (networkKindRef.current === 'none') return;
        if (overlayUpgradeInFlightRef.current.has(hostId)) return;
        const currentConn = connectionsByHostRef.current.get(hostId);
        if (currentConn?.route !== 'relay') return;
        const cred = credsByHostRef.current.get(hostId);
        if (!cred) return;
        const dynamicOverlayHints = overlayHintsByHostRef.current.get(hostId) ?? cred.overlayHints;
        if (!dynamicOverlayHints?.length) return;
        const entry = poolInstance.getSnapshot().find((e) => e.profile.hostId === hostId);
        if (!entry) return;

        overlayUpgradeInFlightRef.current.add(hostId);
        try {
          const effectiveCred: PairedHostCredential = {
            ...cred,
            relayUrl: resolveMobileEffectiveRelayUrl(cred.relayUrl, testEntryEnabled, relayEnvRef.current),
          };
          let overlayConnRef: ConnectedHostSession | undefined;
          const overlayConn = await connectPairedHost({
            cred: effectiveCred,
            dynamicOverlayHints,
            filterOverlayHint: Platform.OS === 'ios' ? isIosAtsSafeDirectEndpoint : undefined,
            networkKind: networkKindRef.current,
            forceOverlayOnly: true,
            overlayTimeoutMs: 1_500,
            appVersion: '0.1.0',
            capabilities: MOBILE_REMOTE_CAPABILITIES,
            onRpcTimeout: () => {
              if (overlayConnRef) probeHostResponsivenessAfterTimeout(hostId, overlayConnRef);
            },
            onClosed: (code, reason) => {
              if (connectionsByHostRef.current.get(hostId) === overlayConn) {
                connectionsByHostRef.current.delete(hostId);
                poolInstance.reportHostClosed(hostId, code, reason);
              }
            },
          });
          overlayConnRef = overlayConn;
          if (poolRef.current !== poolInstance || connectionsByHostRef.current.get(hostId) !== currentConn) {
            overlayConn.close(1000, 'upgrade_superseded');
            return;
          }
          const mode: 'full' | 'presence' = poolInstance.activeHostId === hostId ? 'full' : 'presence';
          const upgradedHandle = await attachConnectedSession(poolInstance, entry.profile, overlayConn, mode);
          poolInstance.replaceHostHandle(hostId, upgradedHandle);
          syncPoolView();
        } catch {
          // Overlay virtual LAN unreachable (e.g. Tailscale/WireGuard not active on phone) — stay smoothly on relay.
        } finally {
          overlayUpgradeInFlightRef.current.delete(hostId);
        }
      };

      const pool = createMultiHostPool({
        workspaceCache,
        onChange: () => syncPoolView(),
        onHostRevoked: async (revokedHostId) => {
          metaPersister.cancelHost(revokedHostId);
          workspaceCache.invalidateHost(revokedHostId);
          deferredPageWritesRef.current.delete(revokedHostId);
          connectionsByHostRef.current.get(revokedHostId)?.close(1000, 'revoked');
          connectionsByHostRef.current.delete(revokedHostId);
          attentionCtrlsByHostRef.current.get(revokedHostId)?.dispose();
          attentionCtrlsByHostRef.current.delete(revokedHostId);
          credsByHostRef.current.delete(revokedHostId);
          syncCursorByHostRef.current.delete(revokedHostId);
          pendingAttentionIdsByHostRef.current.delete(revokedHostId);
          useAttentionStore.getState().syncUnifiedInbox(revokedHostId, null, activeHostRef.current?.hostId);
          clearAttachmentThumbnailCache(revokedHostId);
          void dismissDeliveredNotificationsForHost(revokedHostId).catch(() => {});
          await Promise.all([
            hostManager.wipeRevokedHost(revokedHostId),
            useRosterPrefsStore.getState().wipeHost(revokedHostId),
            draftStore.wipeHost(revokedHostId),
          ]);
          await unregisterHostSealedPush({
            hostId: revokedHostId,
            secrets: secretStorage,
            nativeSealSync: nativePushSealBridge,
          });
          if (activeHostRef.current?.hostId === revokedHostId) {
            const nextCred = await hostManager.getActiveHost().catch(() => null);
            hostSwitchEpochRef.current += 1;
            const nextEpoch = hostSwitchEpochRef.current;
            setActiveHost(nextCred);
            activeHostRef.current = nextCred;
            clearActiveWorkspaceView();
            useAttentionStore.getState().setActiveHostUnifiedInbox(nextCred?.hostId ?? null);
            if (nextCred) {
              void hydrateOfflineSkeleton(nextCred.hostId, nextEpoch).then(() => {
                void hydrateOfflinePagesLazy(nextCred.hostId, nextEpoch);
              });
              void pool.switchActiveHost(nextCred.hostId).catch(() => {});
            }
          }
          syncPoolView();
        },
        connectHost: async (profile, mode) => {
          const cred = credsByHostRef.current.get(profile.hostId);
          if (!cred) throw new RemoteProtocolError('HOST_NOT_FOUND');
          const effectiveCred: PairedHostCredential = {
            ...cred,
            relayUrl: resolveMobileEffectiveRelayUrl(cred.relayUrl, testEntryEnabled, relayEnvRef.current),
          };
          const knownLanHints = lanHintsByHostRef.current.get(profile.hostId);
          const knownOverlayHints = overlayHintsByHostRef.current.get(profile.hostId);

          connectionsByHostRef.current.get(profile.hostId)?.close(1000, 'replacing');
          let connRef: ConnectedHostSession | undefined;
          const conn = await connectPairedHost({
            cred: effectiveCred,
            dynamicLanHint: profile.dynamicLanHint,
            dynamicLanHints: knownLanHints,
            dynamicOverlayHints: knownOverlayHints,
            filterOverlayHint: Platform.OS === 'ios' ? isIosAtsSafeDirectEndpoint : undefined,
            networkKind: networkKindRef.current,
            appVersion: '0.1.0',
            capabilities: MOBILE_REMOTE_CAPABILITIES,
            onRetryAfter: (delayMs) => {
              pool.reportHostRetryAfter(profile.hostId, delayMs);
              appendSecurityEvent(profile.hostId, 'relay', `rate_limited:${Math.ceil(delayMs / 1000)}s`);
            },
            onHostOfflineStandby: (standby) => {
              pool.attachHostStandby(profile.hostId, standby);
            },
            onRpcTimeout: () => {
              if (connRef) {
                probeHostResponsivenessAfterTimeout(profile.hostId, connRef);
              }
            },
            onClosed: (code, reason) => {
              if (connectionsByHostRef.current.get(profile.hostId) === conn) {
                connectionsByHostRef.current.delete(profile.hostId);
                appendSecurityEvent(profile.hostId, conn.route, `closed:${code}:${reason || 'eof'}`);
                pool.reportHostClosed(profile.hostId, code, reason);
              }
            },
          });
          connRef = conn;

          const handle = await attachConnectedSession(pool, profile, conn, mode);

          // If we connected over relay while on Wi-Fi and learned a fresh LAN address, silently upgrade to LAN (P7).
          if (
            conn.route === 'relay' &&
            networkKindRef.current === 'wifi' &&
            (conn.ready.lanHint || conn.ready.lanHints?.length)
          ) {
            setTimeout(() => {
              void tryUpgradeRelayToLan(pool, profile.hostId);
            }, 150);
          } else if (conn.route === 'relay' && conn.ready.overlayHints?.length) {
            setTimeout(() => {
              void tryUpgradeRelayToOverlay(pool, profile.hostId);
            }, 150);
          }

          return handle;
        },
      });

      hosts.forEach((cred, idx) =>
        pool.addHost(
          credToProfile(
            {
              ...cred,
              relayUrl: resolveMobileEffectiveRelayUrl(cred.relayUrl, testEntryEnabled, relayEnvRef.current),
            },
            idx,
          ),
        ),
      );
      poolRef.current = pool;
      tryUpgradeLanRef.current = (hostId: string) => {
        void tryUpgradeRelayToLan(pool, hostId);
      };
      pool.start(targetCred.hostId);
      syncPoolView();
    },
    [
      appendSecurityEvent,
      clearActiveWorkspaceView,
      hydrateActiveHostFull,
      hydrateOfflinePagesLazy,
      hydrateOfflineSkeleton,
      syncPoolView,
      testEntryEnabled,
    ],
  );

  const setRelayEnv = useCallback(
    async (nextEnv: RelayEnvironment) => {
      if (!testEntryEnabled) return;
      relayEnvHydratedRef.current = true;
      relayEnvRef.current = nextEnv;
      setRelayEnvState(nextEnv);
      await saveMobileTestRelayEnv(cacheStorage, nextEnv).catch(() => {});
      await rebuildMultiHostPool(activeHostRef.current?.hostId);
    },
    [rebuildMultiHostPool, testEntryEnabled],
  );

  const probeRelayEnv = useCallback(
    async (env?: RelayEnvironment): Promise<MobileRelayProbeResult> => {
      const target = env ?? relayEnvRef.current;
      return probeMobileOfficialRelay(testEntryEnabled ? target : 'production');
    },
    [testEntryEnabled],
  );

  // Hydrate and sync domestic non-GMS Android foreground keepalive service.
  useEffect(() => {
    if (Platform.OS !== 'android') return;
    let active = true;
    void Promise.resolve(cacheStorage.getItem(NON_GMS_KEEPALIVE_STORAGE_KEY))
      .then((raw) => {
        if (active && raw) setNonGmsKeepaliveModeState(normalizeKeepaliveMode(raw));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  const setNonGmsKeepaliveMode = useCallback((next: NonGmsKeepaliveMode) => {
    const normalized = normalizeKeepaliveMode(next);
    setNonGmsKeepaliveModeState(normalized);
    void Promise.resolve(cacheStorage.setItem(NON_GMS_KEEPALIVE_STORAGE_KEY, normalized)).catch(() => {});
  }, []);

  useEffect(() => {
    if (Platform.OS !== 'android') return;
    const onlineCount = hostPoolEntries.filter((e) => e.connectionState.kind === 'online').length;
    const shouldRun = shouldRunNonGmsKeepalive({
      platform: 'android',
      gmsAvailable,
      mode: nonGmsKeepaliveMode,
      hasPairedHosts: hostPoolEntries.length > 0,
    });
    const copy = formatKeepaliveNotificationCopy(language, activeHost?.hostName, onlineCount);
    void syncNativeKeepaliveService({
      shouldRun,
      title: copy.title,
      body: copy.body,
    });
  }, [activeHost?.hostName, gmsAvailable, hostPoolEntries, language, nonGmsKeepaliveMode]);

  // Observe OS network transitions and AppState lifecycle (M08 + M15).
  useEffect(() => {
    let mounted = true;
    void Network.getNetworkStateAsync()
      .then((state) => {
        if (!mounted) return;
        const kind = mapNetworkState(state);
        networkKindRef.current = kind;
        void poolRef.current?.onNetworkChange(kind);
      })
      .catch(() => {});

    const netSub = Network.addNetworkStateListener((state) => {
      const kind = mapNetworkState(state);
      networkKindRef.current = kind;
      void poolRef.current?.onNetworkChange(kind);
      if (kind === 'wifi' && activeHostRef.current) {
        setTimeout(() => {
          if (activeHostRef.current) tryUpgradeLanRef.current?.(activeHostRef.current.hostId);
        }, 300);
      }
    });

    const appSub = AppState.addEventListener('change', (next) => {
      const mapped = mapAppState(next);
      if (mapped === 'active') {
        clearFormatCaches();
        foregroundCatchUpRef.current?.();
      } else {
        // Flush debounced workspace metadata and composer drafts immediately before OS suspends the app.
        void metaPersister.flushAll().catch(() => {});
        void draftStore.flushAll().catch(() => {});
      }
      void poolRef.current?.onAppStateChange(mapped);
      if (mapped === 'active' && networkKindRef.current === 'wifi' && activeHostRef.current) {
        setTimeout(() => {
          if (activeHostRef.current) tryUpgradeLanRef.current?.(activeHostRef.current.hostId);
        }, 300);
      }
    });

    return () => {
      mounted = false;
      netSub.remove();
      appSub.remove();
    };
  }, []);

  const switchHost = useCallback(
    async (hostId: string) => {
      const cred = credsByHostRef.current.get(hostId);
      if (!cred) return;
      const prevHostId = activeHostRef.current?.hostId;
      if (prevHostId && prevHostId !== hostId) {
        void metaPersister.flushHost(prevHostId).catch(() => {});
        void draftStore.flushAll().catch(() => {});
      }
      hostSwitchEpochRef.current += 1;
      const switchEpoch = hostSwitchEpochRef.current;
      await hostManager.switchActiveHost(hostId).catch(() => {});
      setActiveHost(cred);
      activeHostRef.current = cred;
      useAttentionStore.getState().setActiveHostUnifiedInbox(cred.hostId);
      clearActiveWorkspaceView();
      void hydrateOfflineSkeleton(hostId, switchEpoch).then(() => {
        void hydrateOfflinePagesLazy(hostId, switchEpoch);
      });
      await poolRef.current?.switchActiveHost(hostId).catch(() => {});
      syncPoolView();
    },
    [clearActiveWorkspaceView, hydrateOfflinePagesLazy, hydrateOfflineSkeleton, syncPoolView],
  );

  // Boot restore + deep-link multi-host switch listener (M08 + M14).
  useEffect(() => {
    const initialDeepLinkHost = consumePendingHostSwitchId() ?? undefined;
    void rebuildMultiHostPool(initialDeepLinkHost);
    const offHostLink = subscribePendingHostSwitch((targetHostId) => {
      void switchHost(targetHostId);
    });
    return () => {
      offHostLink();
      poolRef.current?.stopAll();
      for (const conn of connectionsByHostRef.current.values()) {
        conn.close(1000, 'unmount');
      }
      connectionsByHostRef.current.clear();
    };
  }, [rebuildMultiHostPool, switchHost]);

  // Register interactive L2 approval categories, push token rotation, and OS notification tap/actions (M14).
  useEffect(() => {
    void registerNotificationCategories(language);
  }, [language]);

  useEffect(() => {
    const { platform } = resolveMobileDeviceIdentity();
    const offToken = subscribeNativePushTokenChanges((token, apnsEnvironment) => {
      for (const [hostId, conn] of connectionsByHostRef.current.entries()) {
        void registerHostSealedPush({
          hostId,
          platform,
          rpc: conn.rpc,
          secrets: secretStorage,
          pushTokenOverride: token,
          apnsEnvironmentOverride: apnsEnvironment,
          nativeSealSync: nativePushSealBridge,
        })
          .then((res) => {
            if (activeHostRef.current?.hostId === hostId) setPushStatus(res);
          })
          .catch(() => {});
      }
    });

    const offResponse = startNotificationResponseListener((action) => {
      if (action.kind === 'open_deeplink') {
        const targetRoute = interceptIncomingDeepLink(action.deepLink);
        if (targetRoute) {
          try {
            if (isTabRouteHref(targetRoute)) {
              const navAction = resolveTabReturnAction(pathnameRef.current, router.canDismiss());
              if (navAction === 'dismissTo') {
                router.dismissTo(targetRoute as never);
              } else if (navAction === 'replace') {
                router.replace(targetRoute as never);
              } else {
                router.navigate(targetRoute as never);
              }
            } else {
              router.push(targetRoute as never);
            }
          } catch {
            // Router may not be mounted yet; pairIntentStore retains host switch.
          }
        }
        return;
      }

      void runBackgroundQuickApproval({
        hostId: action.hostId,
        attentionId: action.attentionId,
        decision: action.decision,
        requiresUnlock: action.requiresUnlock,
        requestId: action.requestId,
        language: languageRef.current,
        budgetMs: 12_000,
        getExistingRpc: (targetHostId) => connectionsByHostRef.current.get(targetHostId)?.rpc ?? null,
        connectEphemeralHost: async (targetHostId, timeoutMs) => {
          const cred =
            credsByHostRef.current.get(targetHostId) ??
            (await hostManager.listHosts().catch(() => [])).find((h) => h.hostId === targetHostId);
          if (!cred) return null;
          const effectiveCred: PairedHostCredential = {
            ...cred,
            relayUrl: resolveMobileEffectiveRelayUrl(cred.relayUrl, testEntryEnabled, relayEnvRef.current),
          };
          const session = await connectPairedHost({
            cred: effectiveCred,
            dynamicLanHints: lanHintsByHostRef.current.get(targetHostId),
            networkKind: networkKindRef.current,
            lanTimeoutMs: Math.min(timeoutMs, 1_400),
            handshakeTimeoutMs: timeoutMs,
            appVersion: '0.1.0',
            capabilities: MOBILE_REMOTE_CAPABILITIES,
          });
          return {
            rpc: session.rpc,
            close: (code, reason) => session.close(code, reason),
          };
        },
        notifyOutcome: (title, body) => presentLocalNotification(title, body),
      }).catch(() => {});
    });

    return () => {
      offToken();
      offResponse();
    };
  }, []);

  const cancelPairing = useCallback(() => {
    pairingAbortRef.current?.abort();
    pairingAbortRef.current = null;
    setPairingState({ phase: 'idle' });
  }, []);

  const pairWithPayload = useCallback(
    async (payload: PairUriPayload, options?: { method?: 'qr' | 'manual' }): Promise<boolean> => {
      pairingAbortRef.current?.abort();
      const abort = new AbortController();
      pairingAbortRef.current = abort;

      const effectivePayload: PairUriPayload = {
        ...payload,
        relayUrl: resolveMobileEffectiveRelayUrl(payload.relayUrl, testEntryEnabled, relayEnvRef.current),
      };
      const { deviceName, platform } = resolveMobileDeviceIdentity();
      const pairExpiresAt = effectivePayload.expiresAt;
      const defaultHostHint = effectivePayload.lanHint || effectivePayload.directUrl || effectivePayload.relayUrl;
      setPairingState({
        phase: 'submitting',
        hostHint: defaultHostHint,
        expiresAt: pairExpiresAt,
      });

      try {
        const result = await executePairingSubmission({
          payload: effectivePayload,
          deviceName,
          platform,
          method: options?.method ?? 'qr',
          signal: abort.signal,
          onPhase: (phase, info) => {
            setPairingState({ phase, verifyCode: info.verifyCode, hostHint: info.endpoint, expiresAt: pairExpiresAt });
          },
        });

        setPairingState({
          phase: 'connecting',
          verifyCode: result.verifyCode,
          hostHint: defaultHostHint,
        });

        await hostManager.registerPairedHost(result.credential);
        await rebuildMultiHostPool(result.credential.hostId);
        setPairingState({
          phase: 'connected',
          verifyCode: result.verifyCode,
          hostHint: defaultHostHint,
        });
        return true;
      } catch (err) {
        if (err instanceof RemoteProtocolError && err.code === 'PAIR_CANCELLED') {
          setPairingState({ phase: 'idle' });
          return false;
        }
        const code = err instanceof RemoteProtocolError ? err.code : err instanceof Error ? err.message : 'PAIR_FAILED';
        setPairingState({ phase: 'error', errorCode: code });
        return false;
      } finally {
        if (pairingAbortRef.current === abort) pairingAbortRef.current = null;
      }
    },
    [rebuildMultiHostPool, testEntryEnabled],
  );

  const renameHost = useCallback(
    async (hostId: string, alias: string) => {
      const updated = await hostManager.renameHost(hostId, alias);
      if (!updated) return;
      credsByHostRef.current.set(hostId, updated);
      if (activeHostRef.current?.hostId === hostId) setActiveHost(updated);
      await rebuildMultiHostPool(activeHostRef.current?.hostId ?? hostId);
    },
    [rebuildMultiHostPool],
  );

  const removeHost = useCallback(
    async (hostId: string): Promise<boolean> => {
      metaPersister.cancelHost(hostId);
      workspaceCache.invalidateHost(hostId);
      deferredPageWritesRef.current.delete(hostId);
      clearSessionLocationGrantsForHost(hostId);
      const conn = connectionsByHostRef.current.get(hostId);
      await unregisterHostSealedPush({
        hostId,
        rpc: conn?.rpc,
        secrets: secretStorage,
        nativeSealSync: nativePushSealBridge,
      });
      conn?.close(1000, 'user_unpair');
      connectionsByHostRef.current.delete(hostId);
      attentionCtrlsByHostRef.current.get(hostId)?.dispose();
      attentionCtrlsByHostRef.current.delete(hostId);
      syncCursorByHostRef.current.delete(hostId);
      pendingAttentionIdsByHostRef.current.delete(hostId);
      useAttentionStore.getState().syncUnifiedInbox(hostId, null, activeHostRef.current?.hostId);
      clearAttachmentThumbnailCache(hostId);
      void dismissDeliveredNotificationsForHost(hostId).catch(() => {});
      await Promise.all([
        hostManager.wipeRevokedHost(hostId),
        useRosterPrefsStore.getState().wipeHost(hostId),
        draftStore.wipeHost(hostId),
      ]);
      const remaining = await hostManager.listHosts().catch(() => []);
      if (remaining.length === 0) {
        await clearAllOfflineMediaDirs().catch(() => {});
        clearMobileAvatarMemoryCache();
        clearAttachmentThumbnailCache();
        useAttentionStore.getState().clearAllUnifiedInbox();
        poolRef.current?.stopAll();
        poolRef.current = null;
        setActiveHost(null);
        activeHostRef.current = null;
        clearActiveWorkspaceView();
        syncPoolView();
        setPairingState({ phase: 'idle' });
        return true;
      }
      await rebuildMultiHostPool(
        activeHostRef.current?.hostId === hostId ? remaining[0]!.hostId : activeHostRef.current?.hostId,
      );
      return false;
    },
    [clearActiveWorkspaceView, rebuildMultiHostPool, syncPoolView],
  );

  const refreshWorkspace = useCallback(async () => {
    const hostId = activeHostRef.current?.hostId;
    const rpc = getActiveRpc();
    const chatCtrl = chatCtrlRef.current;
    const attCtrl = hostId ? attentionCtrlsByHostRef.current.get(hostId) : undefined;
    const flowCtrl = flowCtrlRef.current;
    if (hostId && rpc && chatCtrl && attCtrl && flowCtrl) {
      // Fast-path incremental revision sync (`sync-v1`, P2-2): 1 RTT or 304-like no-op.
      const prevCursor = syncCursorByHostRef.current.get(hostId);
      try {
        const delta = await rpc.invoke<{
          unchanged?: boolean;
          revision?: number;
          aclVersion?: number;
          hostSummary?: HostSummarySnapshot;
          bots?: MobileBotSummary[];
          botGroups?: MobileBotGroup[];
          flowGroups?: MobileFlowGroup[];
          sidebarPrefs?: MobileSidebarPrefs;
          groupChats?: MobileGroupChat[];
          flows?: MobileFlowSummary[];
          schedules?: MobileScheduleSummary[];
          attentions?: MobileAttentionItem[];
          inboxSnapshot?: UnifiedInboxSnapshot;
        }>('remote.syncSnapshot', {
          sinceRevision: prevCursor?.revision ?? 0,
          sinceAclVersion: prevCursor?.aclVersion ?? -1,
        });
        if (delta && typeof delta.revision === 'number') {
          syncCursorByHostRef.current.set(hostId, {
            revision: delta.revision,
            aclVersion: typeof delta.aclVersion === 'number' ? delta.aclVersion : (prevCursor?.aclVersion ?? 0),
          });
          if (delta.unchanged) return;
          if (delta.hostSummary) setHostSummary(delta.hostSummary);
          if (Array.isArray(delta.bots)) setBots(delta.bots);
          if (Array.isArray(delta.botGroups)) setBotGroups(delta.botGroups);
          if (Array.isArray(delta.flowGroups)) setFlowGroups(delta.flowGroups);
          if (delta.sidebarPrefs) setSidebarPrefs(delta.sidebarPrefs);
          if (Array.isArray(delta.groupChats)) setGroupChats(delta.groupChats);
          if (Array.isArray(delta.flows)) setFlows(normalizeMobileFlowList(delta.flows));
          if (delta.schedules !== undefined) setSchedules(normalizeScheduleList(delta.schedules));
          if (Array.isArray(delta.attentions)) {
            attCtrl.hydrate(delta.attentions);
            reconcileAttentionNotifications(hostId, delta.attentions);
            setAttentions(delta.attentions);
            poolRef.current?.updateHostAttentions(hostId, delta.attentions);
          }
          if (delta.inboxSnapshot && typeof delta.inboxSnapshot === 'object') {
            useAttentionStore.getState().syncUnifiedInbox(hostId, delta.inboxSnapshot, activeHostRef.current?.hostId);
          } else if (delta.inboxSnapshot === null) {
            useAttentionStore.getState().syncUnifiedInbox(hostId, null, activeHostRef.current?.hostId);
          }
          return;
        }
      } catch {
        // Older host without `sync-v1` capability: fall back seamlessly to parallel list calls.
      }
      const [summary, botList, attList, overview] = await Promise.all([
        rpc.invoke<HostSummarySnapshot>('remote.hostSummary', {}),
        chatCtrl.listBots(),
        attCtrl.sync(),
        flowCtrl.listOverview(),
      ]);
      setHostSummary(summary);
      setBots(botList);
      reconcileAttentionNotifications(hostId, attList);
      setAttentions(attList);
      poolRef.current?.updateHostAttentions(hostId, attList);
      setFlows(overview.flows);
      setSchedules(overview.schedules);
      return;
    }
    if (hostId) {
      await rebuildMultiHostPool(hostId);
    }
  }, [getActiveRpc, rebuildMultiHostPool, reconcileAttentionNotifications]);

  const loadBotConversation = useCallback(
    async (
      botId: string,
      requestedSessionId?: string,
      options?: { loadOlder?: boolean },
    ): Promise<string | undefined> => {
      const ctrl = chatCtrlRef.current;
      // Read via ref so `loadBotConversation` and `useRemoteActions()` stay referentially stable.
      if (!ctrl) return requestedSessionId ?? conversationsByBotRef.current[botId]?.[0]?.id;

      if (options?.loadOlder && requestedSessionId) {
        const cursor = nextBeforeSeqRef.current[requestedSessionId];
        if (cursor === undefined) return requestedSessionId;
        const page = await ctrl.loadPage(botId, requestedSessionId, cursor);
        nextBeforeSeqRef.current[requestedSessionId] = page.nextBeforeSeq;
        setHasMoreBySession((prev) => ({ ...prev, [requestedSessionId]: page.hasMore }));
        setMessagesBySession((prev) => ({
          ...prev,
          [requestedSessionId]: mergeOlderMessages(page.messages, prev[requestedSessionId] ?? []),
        }));
        return requestedSessionId;
      }

      const listSeq = (convListSeqByBotRef.current.get(botId) ?? 0) + 1;
      convListSeqByBotRef.current.set(botId, listSeq);
      const opened = await ctrl.openBot(botId, requestedSessionId);
      const convs = opened.sessions;
      // Only commit the latest list response for this BOT to prevent out-of-order overwrites.
      if (convListSeqByBotRef.current.get(botId) === listSeq) {
        setProjectedBotConversations(botId, convs);
      }
      const targetId = opened.activeSessionId;
      if (targetId) {
        activeBotSessionRef.current.set(botId, targetId);
      }
      if (opened.activeRuns?.length) {
        hydrateBotActiveRuns(botId, opened.activeRuns, targetId);
      }
      if (!targetId || !opened.page) return targetId;
      const target = convs.find((c) => c.id === targetId);
      const page = opened.page;
      if (page.etag) pageEtagBySessionRef.current.set(targetId, page.etag);
      nextBeforeSeqRef.current[targetId] = page.nextBeforeSeq;
      setHasMoreBySession((prev) => ({ ...prev, [targetId]: page.hasMore }));
      setProjectedSessionMessages(targetId, page.messages);
      if (opened.latestFailedRun !== undefined) {
        useRunStreamStore.getState().setSessionFailedRun(targetId, opened.latestFailedRun);
      }

      if (activeHostRef.current) {
        const currentHostId = activeHostRef.current.hostId;
        if (convs.length > 0) {
          runPageCacheWrite(currentHostId, () =>
            workspaceCache.saveBotConversations(currentHostId, {
              [botId]: toCacheableConversations(botId, convs),
            }),
          );
        }
        runPageCacheWrite(currentHostId, () =>
          workspaceCache.saveSessionSnapshot(currentHostId, {
            botId,
            sessionId: targetId,
            title: target?.title,
            lastSeq: page.messages.at(-1)?.seq ?? 0,
            updatedAt: Date.now(),
            messages: toCacheableMessages(page.messages),
          }),
        );
      }
      return targetId;
    },
    [hydrateBotActiveRuns, runPageCacheWrite, setProjectedBotConversations, setProjectedSessionMessages],
  );

  const createBotConversation = useCallback(
    async (botId: string, title?: string): Promise<MobileConversationItem | undefined> => {
      const ctrl = chatCtrlRef.current;
      if (!ctrl) return undefined;
      const created = await ctrl.createConversation(botId, title);
      setConversationsByBot((prev) => ({
        ...prev,
        [botId]: [created, ...(prev[botId] ?? []).filter((c) => c.id !== created.id)],
      }));
      setMessagesBySession((prev) => ({ ...prev, [created.id]: [] }));
      setHasMoreBySession((prev) => ({ ...prev, [created.id]: false }));
      nextBeforeSeqRef.current[created.id] = undefined;
      return created;
    },
    [],
  );

  const renameBotConversation = useCallback(async (botId: string, sessionId: string, title: string) => {
    const ctrl = chatCtrlRef.current;
    const trimmed = title.trim();
    if (!ctrl || !trimmed) return;
    let current = (conversationsByBotRef.current[botId] ?? []).find((c) => c.id === sessionId);
    if (typeof current?.version !== 'number') {
      const fresh = await ctrl.listConversations(botId).catch(() => null);
      if (fresh) {
        setConversationsByBot((prev) => ({ ...prev, [botId]: fresh }));
        current = fresh.find((c) => c.id === sessionId);
      }
    }
    try {
      const updated = await ctrl.renameConversation(botId, sessionId, trimmed, current?.version);
      setConversationsByBot((prev) => ({
        ...prev,
        [botId]: (prev[botId] ?? []).map((c) =>
          c.id === sessionId
            ? {
                ...c,
                ...(updated && typeof updated === 'object' ? updated : {}),
                title: updated?.title || trimmed,
                version:
                  typeof updated?.version === 'number'
                    ? updated.version
                    : typeof c.version === 'number'
                      ? c.version + 1
                      : c.version,
              }
            : c,
        ),
      }));
    } catch (err) {
      const fresh = await ctrl.listConversations(botId).catch(() => null);
      if (fresh) {
        setConversationsByBot((prev) => ({ ...prev, [botId]: fresh }));
      }
      throw err;
    }
  }, []);

  const archiveBotConversation = useCallback(async (botId: string, sessionId: string) => {
    const ctrl = chatCtrlRef.current;
    if (!ctrl) return;
    let current = (conversationsByBotRef.current[botId] ?? []).find((c) => c.id === sessionId);
    if (typeof current?.version !== 'number') {
      const fresh = await ctrl.listConversations(botId).catch(() => null);
      if (fresh) {
        setConversationsByBot((prev) => ({ ...prev, [botId]: fresh }));
        current = fresh.find((c) => c.id === sessionId);
      }
    }
    try {
      await ctrl.archiveConversation(botId, sessionId, current?.version);
      setConversationsByBot((prev) => ({
        ...prev,
        [botId]: (prev[botId] ?? []).filter((c) => c.id !== sessionId),
      }));
    } catch (err) {
      const fresh = await ctrl.listConversations(botId).catch(() => null);
      if (fresh) {
        setConversationsByBot((prev) => ({ ...prev, [botId]: fresh }));
      }
      throw err;
    }
  }, []);

  const setConversationPinned = useCallback(async (botId: string, sessionId: string, pinned: boolean) => {
    const ctrl = chatCtrlRef.current;
    if (!ctrl) return;
    await ctrl.setConversationPinned(botId, sessionId, pinned);
    setConversationsByBot((prev) => ({
      ...prev,
      [botId]: (prev[botId] ?? []).map((c) =>
        c.id === sessionId
          ? {
              ...c,
              pinned,
              runtimeSummary: c.runtimeSummary ? { ...c.runtimeSummary, pinned } : c.runtimeSummary,
            }
          : c,
      ),
    }));
  }, []);

  const markConversationRead = useCallback(async (botId: string, sessionId: string) => {
    const ctrl = chatCtrlRef.current;
    if (!ctrl) return;
    await ctrl.markConversationRead(botId, sessionId).catch(() => {});
    setConversationsByBot((prev) => ({
      ...prev,
      [botId]: (prev[botId] ?? []).map((c) =>
        c.id === sessionId && c.runtimeSummary?.unreadDone
          ? {
              ...c,
              runtimeSummary: {
                ...c.runtimeSummary,
                unreadDone: false,
                state: c.runtimeSummary.state === 'unread_done' ? 'idle' : c.runtimeSummary.state,
              },
            }
          : c,
      ),
    }));
  }, []);

  const setConversationPlanMode = useCallback(async (botId: string, sessionId: string, enabled: boolean) => {
    const ctrl = chatCtrlRef.current;
    if (!ctrl) return;
    await ctrl.setConversationPlanMode(botId, sessionId, enabled);
    setConversationsByBot((prev) => ({
      ...prev,
      [botId]: (prev[botId] ?? []).map((c) =>
        c.id === sessionId
          ? {
              ...c,
              planMode: enabled,
              runtimeSummary: c.runtimeSummary ? { ...c.runtimeSummary, planMode: enabled } : c.runtimeSummary,
            }
          : c,
      ),
    }));
  }, []);

  const exportConversationMarkdown = useCallback(async (botId: string, sessionId: string) => {
    const ctrl = chatCtrlRef.current;
    if (!ctrl) return undefined;
    return ctrl.exportConversationMarkdown(botId, sessionId);
  }, []);

  const deleteConversationPreview = useCallback(async (botId: string, sessionId: string) => {
    const ctrl = chatCtrlRef.current;
    if (!ctrl) return undefined;
    return ctrl.deleteConversationPreview(botId, sessionId);
  }, []);

  const deleteConversation = useCallback(async (botId: string, sessionId: string) => {
    const ctrl = chatCtrlRef.current;
    if (!ctrl) return;
    await ctrl.deleteConversation(botId, sessionId);
    setConversationsByBot((prev) => ({
      ...prev,
      [botId]: (prev[botId] ?? []).filter((c) => c.id !== sessionId),
    }));
  }, []);

  const getMentionCatalog = useCallback(
    async (params: {
      botId?: string;
      groupChatId?: string;
      query?: string;
      fileLimit?: number;
    }): Promise<{ hasWorkspace: boolean; truncatedFiles: boolean; items: MentionCandidate[] }> => {
      const rpc = getActiveRpc();
      if (rpc?.hasNegotiatedCapability('composer-ux-v1')) {
        try {
          const res = await rpc.invoke<{
            hasWorkspace?: boolean;
            truncatedFiles?: boolean;
            items?: MentionCandidate[];
          }>('composer.mentionCatalog', {
            ...(params.botId ? { botId: params.botId } : {}),
            ...(params.groupChatId ? { groupChatId: params.groupChatId } : {}),
            ...(params.query ? { query: params.query } : {}),
            fileLimit: params.fileLimit ?? 600,
          });
          if (res && Array.isArray(res.items)) {
            return {
              hasWorkspace: Boolean(res.hasWorkspace),
              truncatedFiles: Boolean(res.truncatedFiles),
              items: res.items,
            };
          }
        } catch {
          // Fall through to local roster fallback for older hosts.
        }
      }
      // Graceful fallback when connected to a host predating `composer-ux-v1`.
      const items: MentionCandidate[] = [];
      const roster = useRosterStore.getState();
      const flowList = useFlowStore.getState().flows;
      const targetGroup = params.groupChatId ? roster.groupChats.find((g) => g.id === params.groupChatId) : undefined;
      if (targetGroup) {
        items.push({
          kind: 'all',
          id: '__all__',
          label: 'all',
          subtitle: String(targetGroup.memberBotIds.length),
        });
      }
      const memberSet = new Set(targetGroup?.memberBotIds ?? []);
      for (const bot of roster.bots) {
        if (bot.archived) continue;
        if (!targetGroup && bot.id === params.botId) continue;
        items.push({
          kind: 'bot',
          id: bot.id,
          label: bot.name,
          subtitle: bot.summary || bot.role,
          groupMember: memberSet.has(bot.id),
          lead: targetGroup?.leadBotId === bot.id,
        });
      }
      for (const flow of flowList) {
        if (flow.archived) continue;
        items.push({
          kind: 'flow',
          id: flow.id,
          label: flow.name,
        });
      }
      const sessions = params.botId ? (conversationsByBotRef.current[params.botId] ?? []) : [];
      for (const sess of sessions.slice(0, 12)) {
        if (sess.archived) continue;
        items.push({
          kind: 'session',
          id: sess.id,
          label: sess.title,
          updatedAt: sess.updatedAt,
        });
      }
      return { hasWorkspace: false, truncatedFiles: false, items };
    },
    [getActiveRpc],
  );

  const searchBotConversations = useCallback(
    async (
      botId: string,
      query: string,
    ): Promise<Array<{ sessionId: string; messageId?: string; snippet: string; title?: string }>> => {
      const ctrl = chatCtrlRef.current;
      if (!ctrl || !query.trim()) return [];
      return ctrl.searchConversations(botId, query.trim());
    },
    [],
  );

  const retryBotMessage = useCallback(
    async (botId: string, sessionId: string, messageId?: string, runId?: string) => {
      const ctrl = chatCtrlRef.current;
      if (!ctrl) return;
      const prevFailed = useRunStreamStore.getState().failedRunBySession[sessionId] ?? null;
      useRunStreamStore.getState().setSessionFailedRun(sessionId, null);
      let res: { runId?: string };
      try {
        res = await ctrl.retryMessage(botId, sessionId, messageId, runId);
      } catch (err) {
        if (prevFailed) {
          useRunStreamStore.getState().setSessionFailedRun(sessionId, prevFailed);
        }
        throw err;
      }
      if (res.runId) {
        registerRunTarget(res.runId, { kind: 'bot', botId, sessionId });
        setActiveRuns((prev) => ({
          ...prev,
          [res.runId!]: prev[res.runId!] ?? {
            runId: res.runId!,
            status: 'running',
            text: '',
            reasoningText: '',
            steps: [],
            lastSeq: 0,
          },
        }));
      }
    },
    [registerRunTarget],
  );

  const editAndResendBotMessage = useCallback(
    async (botId: string, sessionId: string, messageId: string, text: string) => {
      const ctrl = chatCtrlRef.current;
      const trimmed = text.trim();
      if (!ctrl || !trimmed) return;
      useRunStreamStore.getState().setSessionFailedRun(sessionId, null);
      const res = await ctrl.editAndResend(botId, sessionId, messageId, trimmed);
      if (res.runId) {
        registerRunTarget(res.runId, { kind: 'bot', botId, sessionId });
      }
      const page = await ctrl.loadPage(botId, sessionId).catch(() => null);
      if (page) {
        nextBeforeSeqRef.current[sessionId] = page.nextBeforeSeq;
        setHasMoreBySession((prev) => ({ ...prev, [sessionId]: page.hasMore }));
        setProjectedSessionMessages(sessionId, page.messages);
      }
    },
    [registerRunTarget],
  );

  const sendBotMessage = useCallback(
    async (
      botId: string,
      sessionId: string,
      text: string,
      attachmentIds?: string[],
      attachmentPreviews?: MobileChatAttachment[],
      location?: MobileLocationSnapshot,
      contextRefs?: StructuredContextRef[],
    ) => {
      const ctrl = chatCtrlRef.current;
      const trimmed = text.trim();
      if (!ctrl || (!trimmed && !attachmentIds?.length && !contextRefs?.length)) return;
      useRunStreamStore.getState().setSessionFailedRun(sessionId, null);
      const optimistic: MobileChatMessage = {
        id: `local-${Date.now()}`,
        role: 'user',
        text: trimmed,
        createdAt: Date.now(),
        pending: true,
        attachmentIds,
        ...(attachmentPreviews?.length ? { attachments: attachmentPreviews } : {}),
      };
      const localUriById = new Map(
        (attachmentPreviews ?? []).filter((a) => Boolean(a.id && a.localUri)).map((a) => [a.id, a.localUri!]),
      );
      setMessagesBySession((prev) => ({
        ...prev,
        [sessionId]: [...(prev[sessionId] ?? []), optimistic],
      }));
      const calendar = Localization.getCalendars()[0];
      const localeInfo = Localization.getLocales()[0];
      const clientContext = buildMobileClientContext({
        platform: Platform.OS === 'android' ? 'android' : 'ios',
        timezone: calendar?.timeZone ?? undefined,
        locale: localeInfo?.languageTag ?? undefined,
        location: location ?? undefined,
      });
      const res = await ctrl.sendMessage({
        botId,
        sessionId,
        text: trimmed,
        attachmentIds,
        ...(clientContext ? { clientContext } : {}),
        contextRefs,
      });
      if (res.runId) {
        registerRunTarget(res.runId, { kind: 'bot', botId, sessionId });
        setActiveRuns((prev) => ({
          ...prev,
          [res.runId!]: prev[res.runId!] ?? {
            runId: res.runId!,
            status: 'running',
            text: '',
            reasoningText: '',
            steps: [],
            lastSeq: 0,
          },
        }));
      }
      setTimeout(() => {
        void ctrl
          .loadPage(botId, sessionId)
          .then((page) => {
            nextBeforeSeqRef.current[sessionId] = page.nextBeforeSeq;
            setHasMoreBySession((prev) => ({ ...prev, [sessionId]: page.hasMore }));
            const hydratedMessages =
              localUriById.size > 0
                ? page.messages.map((m) =>
                    m.attachments?.length
                      ? {
                          ...m,
                          attachments: m.attachments.map((att) =>
                            localUriById.has(att.id) ? { ...att, localUri: localUriById.get(att.id) } : att,
                          ),
                        }
                      : m,
                  )
                : page.messages;
            setProjectedSessionMessages(sessionId, hydratedMessages);
          })
          .catch(() => {});
      }, 350);
    },
    [registerRunTarget],
  );

  const steerOrQueueBotMessage = useCallback(
    async (
      botId: string,
      sessionId: string,
      runId: string | undefined,
      text: string,
    ): Promise<{ delivery: 'steered' | 'queued'; runId?: string }> => {
      const ctrl = chatCtrlRef.current;
      const trimmed = text.trim();
      if (!ctrl || !trimmed) return { delivery: 'queued' };
      const res = await ctrl.steerOrQueue({ botId, sessionId, runId, text: trimmed });
      if (res.delivery === 'queued' && res.runId) {
        registerRunTarget(res.runId, { kind: 'bot', botId, sessionId });
        setQueuedBySession((prev) => ({
          ...prev,
          [sessionId]: [...(prev[sessionId] ?? []), { runId: res.runId!, text: trimmed }],
        }));
      }
      return res;
    },
    [registerRunTarget],
  );

  const cancelRun = useCallback(
    async (runId: string) => {
      removeQueuedRun(runId);
      await chatCtrlRef.current?.cancelRun(runId);
    },
    [removeQueuedRun],
  );

  const updateQueuedMessage = useCallback(async (sessionId: string, runId: string, text: string) => {
    const ctrl = chatCtrlRef.current;
    const trimmed = text.trim();
    if (!ctrl || !trimmed) return;
    await ctrl.lockQueuedEdit(runId, true).catch(() => {});
    try {
      await ctrl.updateQueued(runId, trimmed);
      setQueuedBySession((prev) => ({
        ...prev,
        [sessionId]: (prev[sessionId] ?? []).map((item) => (item.runId === runId ? { ...item, text: trimmed } : item)),
      }));
    } finally {
      await ctrl.lockQueuedEdit(runId, false).catch(() => {});
    }
  }, []);

  const reorderQueuedMessages = useCallback(async (sessionId: string, runIds: string[]) => {
    const ctrl = chatCtrlRef.current;
    if (!ctrl || runIds.length < 2) return;
    await ctrl.reorderQueued(runIds);
    setQueuedBySession((prev) => {
      const current = prev[sessionId] ?? [];
      const byId = new Map(current.map((item) => [item.runId, item]));
      const reordered = runIds.map((id) => byId.get(id)).filter((x): x is QueuedSessionRun => Boolean(x));
      return { ...prev, [sessionId]: reordered };
    });
  }, []);

  const promoteQueuedToSteer = useCallback(async (sessionId: string, runId: string) => {
    const ctrl = chatCtrlRef.current;
    if (!ctrl) return;
    await ctrl.promoteQueuedToSteer(runId);
    setQueuedBySession((prev) => ({
      ...prev,
      [sessionId]: (prev[sessionId] ?? []).filter((item) => item.runId !== runId),
    }));
  }, []);

  const listModels = useCallback(async (): Promise<MobileModelCatalog> => {
    if (!chatCtrlRef.current) return { connections: [], models: [], routes: [] };
    return chatCtrlRef.current.listModels();
  }, []);

  const selectBotModel = useCallback(async (botId: string, selection: Record<string, unknown>) => {
    if (!chatCtrlRef.current) return;
    const bot = botsRef.current.find((b) => b.id === botId);
    await chatCtrlRef.current.selectModel(botId, selection, bot?.version);
    const updated = await chatCtrlRef.current.listBots().catch(() => null);
    if (updated) setBots(updated);
  }, []);

  const respondHostAttention = useCallback(
    async (
      hostId: string,
      attentionId: string,
      decision: 'allow' | 'deny',
      options?: { answer?: string; confirmedHighRisk?: boolean; rememberForSession?: boolean },
    ) => {
      const attCtrl = attentionCtrlsByHostRef.current.get(hostId);
      if (!attCtrl) return;
      await attCtrl.respond({
        attentionId,
        decision,
        answer: options?.answer,
        confirmedHighRisk: options?.confirmedHighRisk ?? false,
        ...(options?.rememberForSession === true ? { rememberForSession: true } : {}),
      });
      const all = attCtrl.listAll();
      poolRef.current?.updateHostAttentions(hostId, all);
      if (activeHostRef.current?.hostId === hostId) {
        setAttentions(all);
        const rpc = connectionsByHostRef.current.get(hostId)?.rpc;
        if (rpc) {
          const sum = await rpc.invoke<HostSummarySnapshot>('remote.hostSummary', {}).catch(() => null);
          if (sum) setHostSummary(sum);
        }
      }
    },
    [],
  );

  const respondAttention = useCallback(
    async (
      attentionId: string,
      decision: 'allow' | 'deny',
      options?: { answer?: string; confirmedHighRisk?: boolean; rememberForSession?: boolean },
    ) => {
      const hostId = activeHostRef.current?.hostId;
      if (!hostId) return;
      await respondHostAttention(hostId, attentionId, decision, options);
    },
    [respondHostAttention],
  );

  const getAttentionFullPayload = useCallback(async (attentionId: string, hostId?: string) => {
    const resolvedHostId = hostId ?? activeHostRef.current?.hostId;
    if (!resolvedHostId) return null;
    const attCtrl = attentionCtrlsByHostRef.current.get(resolvedHostId);
    if (!attCtrl) return null;
    return attCtrl.getFullPayload(attentionId).catch(() => null);
  }, []);

  const respondSwitchOffer = useCallback(
    async (params: { runId: string; accept: boolean; candidateIndex?: number }) => {
      const hostId = activeHostRef.current?.hostId;
      const attCtrl = hostId ? attentionCtrlsByHostRef.current.get(hostId) : undefined;
      if (!attCtrl) return;
      await attCtrl.respondSwitchOffer(params);
      await attCtrl.sync().catch(() => {});
    },
    [],
  );

  const getFlow = useCallback(async (flowId: string) => {
    if (!flowCtrlRef.current) return null;
    return flowCtrlRef.current.getFlow(flowId);
  }, []);

  const getFlowDetail = useCallback(async (flowId: string) => {
    if (!flowCtrlRef.current) return null;
    return flowCtrlRef.current.getFlowDetail(flowId);
  }, []);

  const getFlowVersion = useCallback(async (flowId: string, version: number): Promise<MobileFlowSummary | null> => {
    if (!flowCtrlRef.current) return null;
    return flowCtrlRef.current.getFlowVersion(flowId, version);
  }, []);

  const reconcileTerminalRun = useCallback(
    (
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
    ) => {
      if (!runId || isRunStatusActive(snapshot.status)) return;
      const merged = chatCtrlRef.current?.reconcileRunSnapshot(runId, snapshot as Record<string, unknown>);
      streamBatcherRef.current?.delete(runId);
      setActiveRuns((prev) => {
        const existing = prev[runId];
        const nextSnap: MobileActiveRunStream = merged ?? {
          ...(existing ?? {
            runId,
            status: snapshot.status,
            text: '',
            reasoningText: '',
            steps: [],
            lastSeq: 0,
          }),
          status: snapshot.status,
          ...(typeof snapshot.text === 'string' && snapshot.text.length >= (existing?.text.length ?? 0)
            ? { text: snapshot.text }
            : {}),
          ...(typeof snapshot.reasoning === 'string' &&
          snapshot.reasoning.length >= (existing?.reasoningText.length ?? 0)
            ? { reasoningText: snapshot.reasoning }
            : {}),
          ...(typeof snapshot.error === 'string' ? { error: snapshot.error } : {}),
          endedAt: snapshot.endedAt ?? existing?.endedAt ?? Date.now(),
          lastSeq: Math.max(existing?.lastSeq ?? 0, snapshot.lastSeq ?? 0),
        };
        return shouldApplyRunSnapshot(existing, nextSnap) ? { ...prev, [runId]: nextSnap } : prev;
      });
      clearRunTarget(runId);
      const rpc = getActiveRpc();
      if (rpc) {
        void rpc.unsubscribe([`run:${runId}` as RemoteTopic]).catch(() => {});
      }
    },
    [clearRunTarget, getActiveRpc],
  );

  useEffect(() => {
    foregroundCatchUpRef.current = () => {
      const hostId = activeHostRef.current?.hostId;
      const rpc = getActiveRpc();
      const chatCtrl = chatCtrlRef.current;
      const flowCtrl = flowCtrlRef.current;
      if (!hostId || !rpc || !chatCtrl) return;
      const trackedIds = Object.entries(activeRunsRef.current)
        .filter(([runId, stream]) => isRunStatusActive(stream.status) || runTargetRef.current.has(runId))
        .map(([runId]) => runId);
      if (trackedIds.length === 0) return;
      for (const runId of trackedIds) {
        void chatCtrl
          .catchUpRun(runId)
          .then((caught) => {
            if (!caught || activeHostRef.current?.hostId !== hostId) return;
            streamBatcherRef.current?.delete(runId);
            setActiveRuns((prev) =>
              shouldApplyRunSnapshot(prev[runId], caught) ? { ...prev, [runId]: caught } : prev,
            );
            if (isRunStatusActive(caught.status)) return;
            reconcileCaughtTerminalRun(hostId, rpc, chatCtrl, flowCtrl, runId, caught);
          })
          .catch(() => {});
      }
    };
    return () => {
      foregroundCatchUpRef.current = null;
    };
  }, [getActiveRpc, reconcileCaughtTerminalRun]);

  const attachFlowRun = useCallback(
    async (
      runId: string,
      flowId: string,
      snapshot?: { status?: string; text?: string; stepResults?: Record<string, unknown> },
    ): Promise<void> => {
      const rpc = getActiveRpc();
      if (!rpc || !runId) return;
      registerRunTarget(runId, { kind: 'flow', flowId });
      setActiveRuns((prev) => ({
        ...prev,
        [runId]: prev[runId] ?? {
          runId,
          status: snapshot?.status ?? 'running',
          text: snapshot?.text ?? '',
          reasoningText: '',
          steps: [],
          ...(snapshot?.stepResults ? { stepResults: snapshot.stepResults as never } : {}),
          lastSeq: 0,
        },
      }));
      await rpc.subscribe([`run:${runId}`]).catch(() => {});
    },
    [getActiveRpc, registerRunTarget],
  );

  const startFlow = useCallback(
    async (
      flowId: string,
      input: Record<string, unknown> = {},
      fields?: readonly MobileFlowInputField[],
      options?: { fromStepId?: string; onlyStepId?: string },
    ): Promise<string | undefined> => {
      if (!flowCtrlRef.current) return undefined;
      const res = await flowCtrlRef.current.startFlow({
        flowId,
        input,
        fields,
        fromStepId: options?.fromStepId,
        onlyStepId: options?.onlyStepId,
      });
      if (res.runId) {
        registerRunTarget(res.runId, { kind: 'flow', flowId });
        setActiveRuns((prev) => ({
          ...prev,
          [res.runId]: prev[res.runId] ?? {
            runId: res.runId,
            status: 'running',
            text: '',
            reasoningText: '',
            steps: [],
            lastSeq: 0,
          },
        }));
      }
      const rpc = getActiveRpc();
      if (rpc) {
        const sum = await rpc.invoke<HostSummarySnapshot>('remote.hostSummary', {}).catch(() => null);
        if (sum) setHostSummary(sum);
      }
      return res.runId;
    },
    [getActiveRpc, registerRunTarget],
  );

  const rerunFlow = useCallback(
    async (
      runId: string,
      flowId: string,
      options?: { fromStepId?: string; onlyStepId?: string },
    ): Promise<string | undefined> => {
      if (!flowCtrlRef.current) return undefined;
      const res = await flowCtrlRef.current.rerun(runId, options);
      if (res?.runId) {
        registerRunTarget(res.runId, { kind: 'flow', flowId });
        setActiveRuns((prev) => ({
          ...prev,
          [res.runId]: prev[res.runId] ?? {
            runId: res.runId,
            status: 'running',
            text: '',
            reasoningText: '',
            steps: [],
            lastSeq: 0,
          },
        }));
      }
      return res?.runId;
    },
    [registerRunTarget],
  );

  const setFlowPaused = useCallback(
    async (flowId: string, expectedVersion: number, paused: boolean): Promise<MobileFlowSummary | undefined> => {
      if (!flowCtrlRef.current) throw new RemoteProtocolError('HOST_OFFLINE');
      const updated = await flowCtrlRef.current.setPaused(flowId, expectedVersion, paused);
      const overview = await flowCtrlRef.current.listOverview().catch(() => null);
      if (overview) setFlows(overview.flows);
      return updated ?? undefined;
    },
    [],
  );

  const applyFlowOps = useCallback(
    async (
      flowId: string,
      expectedVersion: number,
      ops: readonly FlowGraphOp[],
    ): Promise<MobileFlowSummary | undefined> => {
      if (!flowCtrlRef.current) throw new RemoteProtocolError('HOST_OFFLINE');
      const updated = await flowCtrlRef.current.applyOps(flowId, expectedVersion, ops);
      const overview = await flowCtrlRef.current.listOverview().catch(() => null);
      if (overview) setFlows(overview.flows);
      return updated ?? undefined;
    },
    [],
  );

  const exportFlowFile = useCallback(async (flowId: string) => {
    if (!flowCtrlRef.current) throw new RemoteProtocolError('HOST_OFFLINE');
    return flowCtrlRef.current.exportFile(flowId);
  }, []);

  const importFlowFile = useCallback(async (payload: Record<string, unknown>, name?: string) => {
    if (!flowCtrlRef.current) throw new RemoteProtocolError('HOST_OFFLINE');
    const res = await flowCtrlRef.current.importFile(payload, name);
    const overview = await flowCtrlRef.current.listOverview().catch(() => null);
    if (overview) setFlows(overview.flows);
    return res;
  }, []);

  const registerGroupRunStreams = useCallback(
    async (rpc: RemoteRpcClient, groupChatId: string, groupSessionId: string, runIds: string[], roundId?: string) => {
      activeGroupSessionRef.current.set(groupChatId, groupSessionId);
      const ctrl = chatCtrlRef.current;
      const botIdByRunId = new Map<string, string>();
      if (roundId && runIds.length > 0) {
        const round = await rpc.invoke<MobileGroupRound>('groupChats.rounds.get', { roundId }).catch(() => null);
        if (round && Array.isArray(round.targetBotIds) && Array.isArray(round.activeRunIds)) {
          round.activeRunIds.forEach((rid, idx) => {
            const bid = round.targetBotIds[idx];
            if (bid) botIdByRunId.set(rid, bid);
          });
        }
      }
      const activeTopics: RemoteTopic[] = [`group:${groupChatId}:sessions` as RemoteTopic];
      const terminalTopics: RemoteTopic[] = [];
      const seeded: MobileActiveRunStream[] = [];
      for (const rid of runIds) {
        const snapshot: MobileActiveRunStream = {
          runId: rid,
          status: 'running',
          text: '',
          reasoningText: '',
          steps: [],
          lastSeq: 0,
        };
        const merged = ctrl ? ctrl.seedActiveRun(snapshot) : snapshot;
        if (merged.endedAt !== undefined || !isRunStatusActive(merged.status)) {
          clearRunTarget(rid);
          terminalTopics.push(`run:${rid}` as RemoteTopic);
          continue;
        }
        registerRunTarget(rid, {
          kind: 'group',
          groupChatId,
          groupSessionId,
          roundId,
          botId: botIdByRunId.get(rid),
        });
        seeded.push(merged);
        activeTopics.push(`run:${rid}` as RemoteTopic);
      }
      if (seeded.length > 0) {
        setActiveRuns((prev) => {
          let changed = false;
          const next = { ...prev };
          for (const snap of seeded) {
            const existing = next[snap.runId];
            if (!existing || shouldApplyRunSnapshot(existing, snap)) {
              next[snap.runId] = snap;
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      }
      if (terminalTopics.length > 0) {
        void rpc.unsubscribe(terminalTopics).catch(() => {});
      }
      void rpc.subscribe(activeTopics).catch(() => {});
    },
    [clearRunTarget, registerRunTarget],
  );

  const handoffFlowToBot = useCallback(
    async (
      runId: string,
      botId: string,
      options?: {
        targetKind?: 'bot' | 'group';
        groupChatId?: string;
        sessionMode?: 'new' | 'latest';
        note?: string;
      },
    ): Promise<
      | {
          targetKind?: 'bot' | 'group';
          botId?: string;
          groupChatId?: string;
          sessionId?: string;
          groupSessionId?: string;
          roundId?: string;
          runId?: string;
          runIds?: string[];
          round?: { id?: string; activeRunIds?: string[]; targetBotIds?: string[] };
        }
      | undefined
    > => {
      if (!flowCtrlRef.current) return undefined;
      const res = await flowCtrlRef.current.handoffToBot(runId, botId, options);
      if (!res) return res;
      const rpc = getActiveRpc();
      if (res.targetKind === 'group' || options?.targetKind === 'group') {
        const groupChatId = res.groupChatId ?? options?.groupChatId ?? botId;
        const groupSessionId = res.sessionId ?? res.groupSessionId;
        const rawRunIds = Array.isArray(res.runIds)
          ? res.runIds
          : Array.isArray(res.round?.activeRunIds)
            ? res.round.activeRunIds
            : [];
        const runIds = rawRunIds.filter((rid): rid is string => typeof rid === 'string' && rid.length > 0);
        const roundId = res.roundId ?? res.round?.id;
        if (rpc && groupChatId && groupSessionId) {
          await registerGroupRunStreams(rpc, groupChatId, groupSessionId, runIds, roundId);
        }
        return res;
      }

      const targetBotId = res.botId ?? botId;
      const targetSessionId = res.sessionId;
      if (targetBotId && targetSessionId) {
        activeBotSessionRef.current.set(targetBotId, targetSessionId);
        if (res.runId) {
          hydrateBotActiveRuns(
            targetBotId,
            [
              {
                runId: res.runId,
                sessionId: targetSessionId,
                status: 'running',
                text: '',
                reasoningText: '',
                steps: [],
                lastSeq: 0,
              },
            ],
            targetSessionId,
            rpc,
          );
        }
        if (rpc) {
          void rpc.subscribe([`bot:${targetBotId}:sessions` as RemoteTopic]).catch(() => {});
        }
      }
      return res;
    },
    [getActiveRpc, hydrateBotActiveRuns, registerGroupRunStreams],
  );

  const toggleSchedule = useCallback(async (rule: MobileScheduleSummary) => {
    if (!flowCtrlRef.current) return;
    await flowCtrlRef.current.setScheduleEnabled(rule.id, !rule.enabled, rule.version);
    const overview = await flowCtrlRef.current.listOverview();
    setSchedules(overview.schedules);
  }, []);

  const triggerScheduleNow = useCallback(
    async (
      scheduleId: string,
      expectedVersion?: number,
    ): Promise<{ runId?: string; sessionId?: string } | undefined> => {
      if (!flowCtrlRef.current) return undefined;
      const resolvedVersion =
        typeof expectedVersion === 'number'
          ? expectedVersion
          : useFlowStore.getState().schedules.find((item) => item.id === scheduleId)?.version;
      const res = await flowCtrlRef.current.runScheduleNow(scheduleId, resolvedVersion);
      if (!res) return undefined;
      const runId = res.runId ?? res.id;
      const sessionId = res.sessionId ?? res.request?.target?.sessionId ?? res.request?.sessionId;
      return { runId, sessionId };
    },
    [],
  );

  const runScheduleNow = useCallback(
    async (scheduleId: string, expectedVersion?: number): Promise<string | undefined> => {
      const res = await triggerScheduleNow(scheduleId, expectedVersion);
      return res?.runId;
    },
    [triggerScheduleNow],
  );

  const listScheduleOccurrences = useCallback(
    async (scheduleId: string, limit?: number): Promise<MobileScheduleOccurrence[]> => {
      if (!flowCtrlRef.current) return [];
      return flowCtrlRef.current.listScheduleOccurrences(scheduleId, limit);
    },
    [],
  );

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
      const result = await uploadAttachmentChunked(rpc, {
        owner,
        name: file.name,
        mimeType: file.mimeType,
        bytes: file.bytes,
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
      return downloadArtifactChunked(rpc, {
        runId,
        artifactId,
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
      const res = await downloadAttachmentChunked(rpc, {
        attachmentId,
        owner,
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
    [getActiveRpc],
  );

  useEffect(() => {
    setMobileAvatarFetcher(async (assetId: string) => {
      const rpc = getActiveRpc();
      if (!rpc) return undefined;
      return rpc.invoke<RemoteAvatarBlob>('avatars.get', { assetId });
    });
    return () => {
      setMobileAvatarFetcher(null);
    };
  }, [getActiveRpc]);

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
      permissionPolicy?: 'ask' | 'workspace_auto';
    }): Promise<MobileBotSummary | undefined> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      const created = await rpc.invoke<MobileBotSummary>('remote.botCreate', input);
      const updated = await chatCtrlRef.current?.listBots().catch(() => null);
      if (updated) setBots(updated);
      return created;
    },
    [getActiveRpc],
  );

  const updateBot = useCallback(
    async (
      botId: string,
      expectedVersion: number,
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
        allowShell?: false;
        permissionPolicy?: 'ask' | 'workspace_auto';
      },
    ): Promise<MobileBotSummary | undefined> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      const updated = await rpc.invoke<MobileBotSummary>('remote.botUpdate', {
        botId,
        expectedVersion,
        ...patch,
      });
      const list = await chatCtrlRef.current?.listBots().catch(() => null);
      if (list) setBots(list);
      return updated;
    },
    [getActiveRpc],
  );

  const archiveBot = useCallback(
    async (botId: string, expectedVersion: number) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      await rpc.invoke('remote.botArchive', { botId, expectedVersion });
      const list = await chatCtrlRef.current?.listBots().catch(() => null);
      if (list) setBots(list);
    },
    [getActiveRpc],
  );

  const restoreBot = useCallback(
    async (botId: string, expectedVersion: number) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      await rpc.invoke('remote.botRestore', { botId, expectedVersion });
      const list = await chatCtrlRef.current?.listBots().catch(() => null);
      if (list) setBots(list);
    },
    [getActiveRpc],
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
    [getActiveRpc],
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
    [getActiveRpc],
  );

  const getPushPreferences = useCallback(async (): Promise<{
    pushNotificationLevel: 'needs_me' | 'all' | 'off';
    pushDeliveryMode: string;
  } | null> => {
    const rpc = getActiveRpc();
    if (!rpc) return null;
    try {
      const res = await rpc.invoke<{ pushNotificationLevel?: 'needs_me' | 'all' | 'off'; pushDeliveryMode?: string }>(
        'remote.getPushPreferences',
        {},
      );
      return {
        pushNotificationLevel: res?.pushNotificationLevel ?? 'needs_me',
        pushDeliveryMode: res?.pushDeliveryMode ?? 'auto',
      };
    } catch {
      return null;
    }
  }, [getActiveRpc]);

  const setPushNotificationLevel = useCallback(
    async (level: 'needs_me' | 'all' | 'off') => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      await rpc.invoke('remote.setPushNotificationLevel', { pushNotificationLevel: level });
    },
    [getActiveRpc],
  );

  const quietHoursVersionRef = useRef<number | undefined>(undefined);

  const getQuietHours = useCallback(async (): Promise<QuietHoursConfig | null> => {
    const rpc = getActiveRpc();
    if (!rpc) return null;
    try {
      const res = await rpc.invoke<unknown>('settings.getQuietHours', {});
      const unwrapped = unwrapQuietHoursResponse(res);
      if (unwrapped?.version !== undefined) quietHoursVersionRef.current = unwrapped.version;
      return unwrapped?.quietHours ?? null;
    } catch {
      return null;
    }
  }, [getActiveRpc]);

  const getSettingsOverview = useCallback(
    async (includeUsage7d = true): Promise<RemoteSettingsOverviewSnapshot | null> => {
      const rpc = getActiveRpc();
      if (!rpc) return null;
      try {
        const res = await rpc.invoke<unknown>('settings.getOverview', { includeUsage7d });
        return parseRemoteSettingsOverview(res);
      } catch {
        return null;
      }
    },
    [getActiveRpc],
  );

  const setQuietHours = useCallback(
    async (patch: Partial<QuietHoursConfig>): Promise<QuietHoursConfig | null> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      const res = await rpc.invoke<unknown>('settings.setQuietHours', {
        ...patch,
        ...(quietHoursVersionRef.current !== undefined ? { expectedVersion: quietHoursVersionRef.current } : {}),
      });
      const unwrapped = unwrapQuietHoursResponse(res);
      if (unwrapped?.version !== undefined) quietHoursVersionRef.current = unwrapped.version;
      return unwrapped?.quietHours ?? null;
    },
    [getActiveRpc],
  );

  const getProactiveConfig = useCallback(
    async (botId: string): Promise<ProactiveConfigPublic | null> => {
      const rpc = getActiveRpc();
      if (!rpc) return null;
      try {
        return await rpc.invoke<ProactiveConfigPublic>('proactive.getConfig', { botId });
      } catch {
        return null;
      }
    },
    [getActiveRpc],
  );

  const saveProactiveConfig = useCallback(
    async (input: {
      botId: string;
      enabled?: boolean;
      cadence?: ProactiveConfigPublic['cadence'];
      checklistItems?: ProactiveConfigPublic['checklistItems'];
      dailyTokenBudget?: number;
      dailyNotificationCap?: number;
      activeHoursOverride?: ProactiveConfigPublic['activeHoursOverride'];
    }): Promise<ProactiveConfigPublic | null> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      return rpc.invoke<ProactiveConfigPublic>('proactive.saveConfig', input);
    },
    [getActiveRpc],
  );

  const sendProactiveFeedbackAction = useCallback(
    async (input: {
      botId: string;
      sessionId?: string;
      messageId?: string;
      blockId: string;
      action: 'act' | 'dismiss' | 'throttle' | 'pause';
      actionId?: string;
      prompt?: string;
    }) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      await rpc.invoke('proactive.feedbackAction', input);
    },
    [getActiveRpc],
  );

  const resolveHostRpc = useCallback(
    (targetHostId?: string): { rpc: RemoteRpcClient; resolvedHostId: string } | null => {
      const resolvedHostId = targetHostId || activeHostRef.current?.hostId;
      if (!resolvedHostId) return null;
      const conn = connectionsByHostRef.current.get(resolvedHostId);
      if (conn?.rpc) return { rpc: conn.rpc, resolvedHostId };
      const activeRpc = getActiveRpc();
      if (activeRpc && resolvedHostId === activeHostRef.current?.hostId) {
        return { rpc: activeRpc, resolvedHostId };
      }
      return null;
    },
    [getActiveRpc],
  );

  const fetchUnifiedInbox = useCallback(
    async (targetHostId?: string): Promise<UnifiedInboxSnapshot | null> => {
      const resolved = resolveHostRpc(targetHostId);
      if (!resolved) return null;
      const { rpc, resolvedHostId } = resolved;
      if (rpc.hasNegotiatedCapability('unified-inbox-v1')) {
        try {
          const snap = await rpc.invoke<UnifiedInboxSnapshot>('inbox.snapshot', { includeResolved: true });
          useAttentionStore.getState().syncUnifiedInbox(resolvedHostId, snap, activeHostRef.current?.hostId);
          return snap;
        } catch {
          return null;
        }
      }
      // Graceful legacy host fallback without `unified-inbox-v1`.
      const rawAttentions = useAttentionStore.getState().attentions as unknown as LegacyAttentionInput[];
      const roster = useRosterStore.getState();
      const flowState = useFlowStore.getState();
      const botNames = new Map(roster.bots.map((b) => [b.id, b.name]));
      const flowNames = new Map(flowState.flows.map((f) => [f.id, f.name]));
      return buildLegacyInboxSnapshot({ attentions: rawAttentions, botNames, flowNames });
    },
    [resolveHostRpc],
  );

  const dismissInboxItems = useCallback(
    async (itemIds: string[], targetHostId?: string): Promise<InboxDismissResponse> => {
      const resolved = resolveHostRpc(targetHostId);
      if (!resolved) throw new RemoteProtocolError('HOST_OFFLINE');
      const res = await resolved.rpc.invoke<InboxDismissResponse>('inbox.dismiss', { itemIds });
      void fetchUnifiedInbox(resolved.resolvedHostId);
      return res;
    },
    [fetchUnifiedInbox, resolveHostRpc],
  );

  const undismissInboxItems = useCallback(
    async (itemIds: string[], targetHostId?: string): Promise<{ restoredCount: number }> => {
      const resolved = resolveHostRpc(targetHostId);
      if (!resolved) throw new RemoteProtocolError('HOST_OFFLINE');
      const res = await resolved.rpc.invoke<{ restoredCount: number }>('inbox.undismiss', { itemIds });
      void fetchUnifiedInbox(resolved.resolvedHostId);
      return res;
    },
    [fetchUnifiedInbox, resolveHostRpc],
  );

  const runInboxBatchAction = useCallback(
    async (
      action: InboxBatchActionType,
      targets: InboxBatchTarget[],
      targetHostId?: string,
    ): Promise<InboxBatchActionResponse> => {
      const resolved = resolveHostRpc(targetHostId);
      if (!resolved) throw new RemoteProtocolError('HOST_OFFLINE');
      const res = await resolved.rpc.invoke<InboxBatchActionResponse>('inbox.batchAction', { action, targets });
      void fetchUnifiedInbox(resolved.resolvedHostId);
      return res;
    },
    [fetchUnifiedInbox, resolveHostRpc],
  );

  const markAllInboxRead = useCallback(
    async (scope: 'all' | 'bots' | 'groups' = 'all', targetHostId?: string): Promise<InboxMarkAllReadResponse> => {
      const resolved = resolveHostRpc(targetHostId);
      if (!resolved) throw new RemoteProtocolError('HOST_OFFLINE');
      const res = await resolved.rpc.invoke<InboxMarkAllReadResponse>('inbox.markAllRead', { scope });
      void fetchUnifiedInbox(resolved.resolvedHostId);
      return res;
    },
    [fetchUnifiedInbox, resolveHostRpc],
  );

  const undoInboxAction = useCallback(
    async (undoToken: string, targetHostId?: string): Promise<InboxUndoResponse> => {
      const resolved = resolveHostRpc(targetHostId);
      if (!resolved) throw new RemoteProtocolError('HOST_OFFLINE');
      const res = await resolved.rpc.invoke<InboxUndoResponse>('inbox.undo', { undoToken });
      void fetchUnifiedInbox(resolved.resolvedHostId);
      return res;
    },
    [fetchUnifiedInbox, resolveHostRpc],
  );

  const listFlowRetrospective = useCallback(
    async (
      flowId: string,
      options?: { includeHistory?: boolean; limit?: number },
      targetHostId?: string,
    ): Promise<MobileFlowRetrospectiveListResponse> => {
      const resolved = resolveHostRpc(targetHostId);
      if (!resolved) return { items: [], inFlight: false };
      try {
        const res = await resolved.rpc.invoke<MobileFlowRetrospectiveListResponse>('flows.retrospective.list', {
          flowId,
          ...(options ?? {}),
        });
        return {
          flowId: res?.flowId ?? flowId,
          items: Array.isArray(res?.items) ? res.items : [],
          inFlight: Boolean(res?.inFlight),
          cooldownUntil: res?.cooldownUntil,
          backoffUntil: res?.backoffUntil,
        };
      } catch {
        return { items: [], inFlight: false };
      }
    },
    [resolveHostRpc],
  );

  const triggerFlowRetrospective = useCallback(
    async (
      flowId: string,
      targetHostId?: string,
    ): Promise<{ kind?: 'stage_a' | 'queued'; suggestion?: { id: string }; run?: { id: string } }> => {
      const resolved = resolveHostRpc(targetHostId);
      if (!resolved) throw new RemoteProtocolError('HOST_OFFLINE');
      const res = await resolved.rpc.invoke<{
        kind?: 'stage_a' | 'queued';
        suggestion?: { id: string };
        run?: { id: string };
      }>('flows.retrospective.trigger', { flowId });
      void fetchUnifiedInbox(resolved.resolvedHostId);
      return res ?? {};
    },
    [fetchUnifiedInbox, resolveHostRpc],
  );

  const applyFlowOptimization = useCallback(
    async (
      params: { suggestionId: string; expectedFlowVersion: number; rerunAfterApply?: boolean },
      targetHostId?: string,
    ): Promise<{ flow: MobileFlowSummary; undoToken?: string; rerunId?: string }> => {
      const resolved = resolveHostRpc(targetHostId);
      if (!resolved) throw new RemoteProtocolError('HOST_OFFLINE');
      const res = await resolved.rpc.invoke<{ flow: MobileFlowSummary; undoToken?: string; rerunId?: string }>(
        'flows.retrospective.apply',
        params,
      );
      if (res?.flow && resolved.resolvedHostId === useHostSessionStore.getState().activeHost?.hostId) {
        const normalized = normalizeMobileFlowList([res.flow])[0] ?? res.flow;
        setFlows((prev) => prev.map((f) => (f.id === normalized.id ? normalized : f)));
      }
      void fetchUnifiedInbox(resolved.resolvedHostId);
      return res;
    },
    [fetchUnifiedInbox, resolveHostRpc],
  );

  const rollbackFlowOptimization = useCallback(
    async (
      params: { suggestionId: string; force?: boolean },
      targetHostId?: string,
    ): Promise<{ flow: MobileFlowSummary }> => {
      const resolved = resolveHostRpc(targetHostId);
      if (!resolved) throw new RemoteProtocolError('HOST_OFFLINE');
      const res = await resolved.rpc.invoke<{ flow: MobileFlowSummary }>('flows.retrospective.rollback', params);
      if (res?.flow && resolved.resolvedHostId === useHostSessionStore.getState().activeHost?.hostId) {
        const normalized = normalizeMobileFlowList([res.flow])[0] ?? res.flow;
        setFlows((prev) => prev.map((f) => (f.id === normalized.id ? normalized : f)));
      }
      void fetchUnifiedInbox(resolved.resolvedHostId);
      return res;
    },
    [fetchUnifiedInbox, resolveHostRpc],
  );

  const dismissFlowOptimization = useCallback(
    async (suggestionId: string, targetHostId?: string): Promise<{ undoToken?: string }> => {
      const resolved = resolveHostRpc(targetHostId);
      if (!resolved) throw new RemoteProtocolError('HOST_OFFLINE');
      const res = await resolved.rpc.invoke<{ undoToken?: string }>('flows.retrospective.dismiss', { suggestionId });
      void fetchUnifiedInbox(resolved.resolvedHostId);
      return res ?? {};
    },
    [fetchUnifiedInbox, resolveHostRpc],
  );

  const undoFlowOptimization = useCallback(
    async (
      undoToken: string,
      targetHostId?: string,
    ): Promise<{ kind: 'apply' | 'dismiss'; flow?: MobileFlowSummary }> => {
      const resolved = resolveHostRpc(targetHostId);
      if (!resolved) throw new RemoteProtocolError('HOST_OFFLINE');
      const res = await resolved.rpc.invoke<{ kind: 'apply' | 'dismiss'; flow?: MobileFlowSummary }>(
        'flows.retrospective.undo',
        { undoToken },
      );
      if (res?.flow && resolved.resolvedHostId === useHostSessionStore.getState().activeHost?.hostId) {
        const normalized = normalizeMobileFlowList([res.flow])[0] ?? res.flow;
        setFlows((prev) => prev.map((f) => (f.id === normalized.id ? normalized : f)));
      }
      void fetchUnifiedInbox(resolved.resolvedHostId);
      return res;
    },
    [fetchUnifiedInbox, resolveHostRpc],
  );

  const handoffFlowOptimizationToBot = useCallback(
    async (
      params: { suggestionId: string; botId?: string; sessionMode?: 'new' | 'latest'; note?: string },
      targetHostId?: string,
    ): Promise<{ botId: string; sessionId: string; runId?: string }> => {
      const resolved = resolveHostRpc(targetHostId);
      if (!resolved) throw new RemoteProtocolError('HOST_OFFLINE');
      const res = await resolved.rpc.invoke<{ botId: string; sessionId: string; runId?: string }>(
        'flows.retrospective.handoffToBot',
        params,
      );
      void fetchUnifiedInbox(resolved.resolvedHostId);
      return res;
    },
    [fetchUnifiedInbox, resolveHostRpc],
  );

  const rollbackFlowVersion = useCallback(
    async (
      params: { flowId: string; targetVersion: number; expectedVersion: number },
      targetHostId?: string,
    ): Promise<MobileFlowSummary> => {
      const resolved = resolveHostRpc(targetHostId);
      if (!resolved) throw new RemoteProtocolError('HOST_OFFLINE');
      const updated = await resolved.rpc.invoke<MobileFlowSummary>('flows.rollbackVersion', params);
      if (updated) {
        const normalized = normalizeMobileFlowList([updated])[0] ?? updated;
        if (resolved.resolvedHostId === useHostSessionStore.getState().activeHost?.hostId) {
          setFlows((prev) => prev.map((f) => (f.id === normalized.id ? normalized : f)));
        }
        return normalized;
      }
      return updated;
    },
    [resolveHostRpc],
  );

  const listBotWaits = useCallback(
    async (botId: string): Promise<BotEventWaitPublic[]> => {
      const rpc = getActiveRpc();
      if (!rpc) return [];
      try {
        const rows = await rpc.invoke<BotEventWaitPublic[]>('waits.list', { botId, status: 'waiting' });
        return Array.isArray(rows) ? rows : [];
      } catch {
        return [];
      }
    },
    [getActiveRpc],
  );

  const closeBotWait = useCallback(
    async (waitId: string) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      await rpc.invoke('waits.close', { id: waitId });
    },
    [getActiveRpc],
  );

  const setBotNotificationLevel = useCallback(
    async (botId: string, level: BotNotificationLevel | null) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      await rpc.invoke('bots.setNotificationLevel', { id: botId, notificationLevel: level });
    },
    [getActiveRpc],
  );

  const listWebhooks = useCallback(async (): Promise<InboundWebhookSummary[]> => {
    const rpc = getActiveRpc();
    if (!rpc) return [];
    try {
      const rows = await rpc.invoke<InboundWebhookSummary[]>('webhooks.list', {});
      return Array.isArray(rows) ? rows : [];
    } catch {
      return [];
    }
  }, [getActiveRpc]);

  const getWebhookRelayStatus = useCallback(async (): Promise<WebhookRelayStatusSummary | null> => {
    const rpc = getActiveRpc();
    if (!rpc) return null;
    try {
      return await rpc.invoke<WebhookRelayStatusSummary>('webhooks.getRelayStatus', {});
    } catch {
      return null;
    }
  }, [getActiveRpc]);

  const setWebhookEnabled = useCallback(
    async (id: string, enabled: boolean): Promise<InboundWebhookSummary | null> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      return rpc.invoke<InboundWebhookSummary>('webhooks.setEnabled', { id, enabled });
    },
    [getActiveRpc],
  );

  const rotateWebhookUrl = useCallback(
    async (id: string): Promise<InboundWebhookSummary | null> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      const res = await rpc.invoke<{ webhook?: InboundWebhookSummary }>('webhooks.rotateUrl', { id });
      return res?.webhook ?? null;
    },
    [getActiveRpc],
  );

  const listWebhookDeliveries = useCallback(
    async (id: string, limit = 20): Promise<WebhookDeliveryLogPublic[]> => {
      const rpc = getActiveRpc();
      if (!rpc) return [];
      try {
        const rows = await rpc.invoke<WebhookDeliveryLogPublic[]>('webhooks.listDeliveries', { id, limit });
        return Array.isArray(rows) ? rows : [];
      } catch {
        return [];
      }
    },
    [getActiveRpc],
  );

  const sendTestPush = useCallback(async () => {
    const rpc = getActiveRpc();
    if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
    return rpc.invoke<{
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
    }>('remote.testPush', {});
  }, [getActiveRpc]);

  const listFlowTemplates = useCallback(async (): Promise<MobileFlowTemplate[]> => {
    const rpc = getActiveRpc();
    if (!rpc) return [];
    const rows = await rpc.invoke<MobileFlowTemplate[]>('flows.templates', {}).catch(() => []);
    return Array.isArray(rows) ? rows : [];
  }, [getActiveRpc]);

  const saveFlow = useCallback(
    async (input: Record<string, unknown>): Promise<MobileFlowSummary | undefined> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      const saved = await rpc.invoke<MobileFlowSummary>('remote.flowSave', input);
      const overview = await flowCtrlRef.current?.listOverview().catch(() => null);
      if (overview) {
        setFlows(overview.flows);
        setSchedules(overview.schedules);
      }
      return saved ? (normalizeMobileFlowList([saved])[0] ?? saved) : undefined;
    },
    [getActiveRpc],
  );

  const archiveFlow = useCallback(
    async (flowId: string, expectedVersion: number) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      await rpc.invoke('remote.flowArchive', { flowId, expectedVersion });
      const overview = await flowCtrlRef.current?.listOverview().catch(() => null);
      if (overview) setFlows(overview.flows);
    },
    [getActiveRpc],
  );

  const restoreFlow = useCallback(
    async (flowId: string, expectedVersion: number) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      await rpc.invoke('remote.flowRestore', { flowId, expectedVersion });
      const overview = await flowCtrlRef.current?.listOverview().catch(() => null);
      if (overview) setFlows(overview.flows);
    },
    [getActiveRpc],
  );

  const deleteFlow = useCallback(
    async (flowId: string, expectedVersion: number) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      await rpc.invoke('remote.flowDelete', { flowId, expectedVersion });
      const overview = await flowCtrlRef.current?.listOverview().catch(() => null);
      if (overview) setFlows(overview.flows);
    },
    [getActiveRpc],
  );

  const previewSchedule = useCallback(
    async (timing: Record<string, unknown>): Promise<{ nextAt?: number; next: number[] }> => {
      const rpc = getActiveRpc();
      if (!rpc) return { next: [] };
      const res = await rpc.invoke<{ nextAt?: number; next?: number[] }>('schedules.preview', timing);
      return {
        nextAt: res?.nextAt,
        next: Array.isArray(res?.next) ? res.next : [],
      };
    },
    [getActiveRpc],
  );

  const saveSchedule = useCallback(
    async (input: Record<string, unknown>): Promise<MobileScheduleSummary | undefined> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      const saved = await rpc.invoke<MobileScheduleSummary>('remote.scheduleSave', input);
      const overview = await flowCtrlRef.current?.listOverview().catch(() => null);
      if (overview) setSchedules(overview.schedules);
      return saved;
    },
    [getActiveRpc],
  );

  const deleteSchedule = useCallback(
    async (id: string, expectedVersion: number) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      await rpc.invoke('remote.scheduleDelete', { id, expectedVersion });
      const overview = await flowCtrlRef.current?.listOverview().catch(() => null);
      if (overview) setSchedules(overview.schedules);
    },
    [getActiveRpc],
  );

  const saveBotMemory = useCallback(
    async (input: {
      botId: string;
      id?: string;
      expectedVersion?: number;
      text: string;
      tier?: 'essential' | 'searchable';
      pinned?: boolean;
      until?: string | null;
    }): Promise<MobileMemoryItem | undefined> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      return rpc.invoke<MobileMemoryItem>('memory.save', input);
    },
    [getActiveRpc],
  );

  const deleteBotMemory = useCallback(
    async (botId: string, id: string, expectedVersion: number) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      await rpc.invoke('memory.delete', { botId, id, expectedVersion });
    },
    [getActiveRpc],
  );

  const setBotMemoryTier = useCallback(
    async (botId: string, id: string, expectedVersion: number, tier: 'essential' | 'searchable') => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      return rpc.invoke<MobileMemoryItem>('memory.setTier', { botId, id, expectedVersion, tier });
    },
    [getActiveRpc],
  );

  const setBotMemoryPinned = useCallback(
    async (botId: string, id: string, expectedVersion: number, pinned: boolean) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      return rpc.invoke<MobileMemoryItem>('memory.setPinned', { botId, id, expectedVersion, pinned });
    },
    [getActiveRpc],
  );

  const setBotMemoryExpiry = useCallback(
    async (botId: string, id: string, expectedVersion: number, until: string | null) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      return rpc.invoke<MobileMemoryItem>('memory.setExpiry', { botId, id, expectedVersion, until });
    },
    [getActiveRpc],
  );

  const restoreRetiredBotMemory = useCallback(
    async (botId: string, id: string, expectedVersion: number) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      return rpc.invoke<MobileMemoryItem>('memory.restoreRetired', { botId, id, expectedVersion });
    },
    [getActiveRpc],
  );

  const curateBotMemoryNow = useCallback(
    async (botId: string) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      return rpc.invoke<{ queued?: boolean; expiryOnly?: boolean }>('memory.curateNow', { botId });
    },
    [getActiveRpc],
  );

  const previewUndoMemoryCuration = useCallback(
    async (botId: string, batchId: string) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      return rpc.invoke<MobileMemoryUndoPreview>('memory.previewUndoCurationBatch', { botId, batchId });
    },
    [getActiveRpc],
  );

  const undoMemoryCurationBatch = useCallback(
    async (botId: string, batchId: string, mode: 'strict' | 'skip_conflicts' = 'strict') => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      return rpc.invoke<MobileMemoryUndoResult>('memory.undoCurationBatch', { botId, batchId, mode });
    },
    [getActiveRpc],
  );

  const listMemoryCandidates = useCallback(
    async (botId: string): Promise<MobileMemoryCandidate[]> => {
      const rpc = getActiveRpc();
      if (!rpc) return [];
      const rows = await rpc.invoke<MobileMemoryCandidate[]>('memory.candidates', { botId }).catch(() => []);
      return Array.isArray(rows) ? rows.filter((c) => c.status === 'pending') : [];
    },
    [getActiveRpc],
  );

  const applyMemoryCandidate = useCallback(
    async (botId: string, candidateId: string, expectedVersion: number, editedText?: string) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      await rpc.invoke('memory.applyCandidate', {
        botId,
        id: candidateId,
        expectedVersion,
        ...(editedText ? { editedText } : {}),
      });
    },
    [getActiveRpc],
  );

  const rejectMemoryCandidate = useCallback(
    async (botId: string, candidateId: string, expectedVersion: number) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      await rpc.invoke('memory.rejectCandidate', {
        botId,
        id: candidateId,
        expectedVersion,
      });
    },
    [getActiveRpc],
  );

  const askSideQuestion = useCallback(
    async (
      botId: string,
      sessionId: string,
      question: string,
      anchorMessageId?: string,
    ): Promise<MobileSideQuestionResult | null> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      return rpc.invoke<MobileSideQuestionResult>('conversations.askSideQuestion', {
        botId,
        sessionId,
        question,
        ...(anchorMessageId ? { anchorMessageId } : {}),
      });
    },
    [getActiveRpc],
  );

  const deleteConversationMessage = useCallback(
    async (botId: string, sessionId: string, messageId: string) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      await rpc.invoke('conversations.deleteMessage', {
        botId,
        sessionId,
        messageId,
        confirmedHighRisk: true,
      });
      await loadBotConversation(botId, sessionId).catch(() => {});
    },
    [getActiveRpc, loadBotConversation],
  );

  const listBotTasks = useCallback(
    async (
      botId: string,
      sessionId?: string,
      includeTerminal = false,
    ): Promise<import('../features/bots/botChatStore').MobileAsyncBotTask[]> => {
      const rpc = getActiveRpc();
      if (!rpc) return [];
      try {
        const rows = await rpc.invoke<import('../features/bots/botChatStore').MobileAsyncBotTask[]>('botTasks.list', {
          botId,
          ...(sessionId ? { sessionId } : {}),
          includeTerminal,
        });
        return Array.isArray(rows) ? rows : [];
      } catch {
        return [];
      }
    },
    [getActiveRpc],
  );

  const cancelBotTask = useCallback(
    async (taskId: string) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      await rpc.invoke('botTasks.cancel', { taskId });
    },
    [getActiveRpc],
  );

  const clearLocalOfflineCache = useCallback(async () => {
    const knownHostIds = new Set<string>(credsByHostRef.current.keys());
    if (activeHostRef.current?.hostId) knownHostIds.add(activeHostRef.current.hostId);
    for (const hid of knownHostIds) {
      metaPersister.cancelHost(hid);
      deferredPageWritesRef.current.delete(hid);
    }
    metaPersister.resetSignatures();
    await Promise.all([
      ...[...knownHostIds].map((hid) => workspaceCache.wipeHost(hid).catch(() => {})),
      useRosterPrefsStore
        .getState()
        .clearAll()
        .catch(() => {}),
      draftStore.clearAll().catch(() => {}),
      clearAllOfflineMediaDirs().catch(() => {}),
    ]);
    clearMobileAvatarMemoryCache();
    clearAttachmentThumbnailCache();
    useAttentionStore.getState().clearAllUnifiedInbox();
    const activeId = activeHostRef.current?.hostId;
    if (activeId && connectionsByHostRef.current.has(activeId)) {
      syncCursorByHostRef.current.delete(activeId);
      await refreshWorkspace().catch(() => {});
    } else {
      useAttentionStore.getState().syncAttentions([], []);
      if (activeId) {
        clearActiveWorkspaceView();
      }
    }
  }, [clearActiveWorkspaceView, refreshWorkspace]);

  const disconnectAndReset = useCallback(async () => {
    const activeId = activeHostRef.current?.hostId;
    if (activeId) {
      await removeHost(activeId);
    }
  }, [removeHost]);

  const pendingAttentionCount = useMemo(
    () =>
      allPendingAttentions.length > 0
        ? allPendingAttentions.length
        : attentions.filter((a) => a.status === 'pending').length,
    [allPendingAttentions.length, attentions],
  );

  const derivedRunsRef = useRef<ReturnType<typeof deriveRunIndexes> | undefined>(undefined);
  const { activeRunsBySession, activeRunsByGroupSession, activeRunByFlow, activeBotIds } = useMemo(() => {
    const next = deriveRunIndexes(activeRuns, runTargets, derivedRunsRef.current);
    derivedRunsRef.current = next;
    return next;
  }, [activeRuns, runTargets]);

  // Synchronize fine-grained Zustand stores per domain slice so screens using
  // selectors only re-render when their exact subscribed fields change.
  useEffect(() => {
    useHostSessionStore.getState().patch({
      bootReady,
      hydrationState,
      quietStartUntil,
      language,
      testEntryEnabled,
      relayEnv,
      connectionState,
      pairingState,
      activeHost,
      hostPoolEntries,
      pushStatus,
      gmsAvailable,
      nonGmsKeepaliveMode,
      hostSummary,
      effectiveAcl,
      hostCapabilities,
      securityEvents,
    });
  }, [
    bootReady,
    hydrationState,
    quietStartUntil,
    language,
    testEntryEnabled,
    relayEnv,
    connectionState,
    pairingState,
    activeHost,
    hostPoolEntries,
    pushStatus,
    gmsAvailable,
    nonGmsKeepaliveMode,
    hostSummary,
    effectiveAcl,
    hostCapabilities,
    securityEvents,
  ]);

  useEffect(() => {
    useRosterStore.getState().patch({ bots, botGroups, sidebarPrefs, groupChats });
  }, [bots, botGroups, sidebarPrefs, groupChats]);

  useEffect(() => {
    useChatStore.getState().patch({
      conversationsByBot,
      messagesBySession,
      hasMoreBySession,
      queuedBySession,
      groupSessionsByChat,
      groupMessagesBySession,
    });
  }, [
    conversationsByBot,
    messagesBySession,
    hasMoreBySession,
    queuedBySession,
    groupSessionsByChat,
    groupMessagesBySession,
  ]);

  useEffect(() => {
    useRunStreamStore.getState().syncRuns(activeRuns, runTargets);
  }, [activeRuns, runTargets]);

  useEffect(() => {
    useFlowStore.getState().patch({ flows, flowGroups, schedules });
  }, [flows, flowGroups, schedules]);

  useEffect(() => {
    useAttentionStore.getState().syncAttentions(attentions, allPendingAttentions);
  }, [attentions, allPendingAttentions]);

  // Single debounced write-back trigger for ALL live workspace metadata mutations
  // (groups, group chats, sidebar pins/order, BOTs, Flows, schedules, ACL, capabilities, and Inbox).
  useEffect(() => {
    const hostId = activeHost?.hostId;
    if (!hostId || hydrationState !== 'live') return;
    useRosterPrefsStore.getState().pruneGroups(
      hostId,
      botGroups.map((g) => g.id),
      flowGroups.map((g) => g.id),
    );
    metaPersister.schedule(hostId, () => {
      if (activeHostRef.current?.hostId !== hostId || hydrationStateRef.current !== 'live') return null;
      return buildWorkspaceMetaPatch({
        bots: useRosterStore.getState().bots,
        botGroups: useRosterStore.getState().botGroups,
        flowGroups: useFlowStore.getState().flowGroups,
        sidebarPrefs: useRosterStore.getState().sidebarPrefs,
        groupChats: useRosterStore.getState().groupChats,
        flows: useFlowStore.getState().flows,
        schedules: useFlowStore.getState().schedules,
        effectiveAcl: useHostSessionStore.getState().effectiveAcl,
        hostCapabilities: useHostSessionStore.getState().hostCapabilities,
        hostSummary: useHostSessionStore.getState().hostSummary,
        inboxSnapshot: useAttentionStore.getState().unifiedInboxByHost[hostId] ?? null,
        language: languageRef.current,
      });
    });
  }, [
    activeHost?.hostId,
    hydrationState,
    bots,
    botGroups,
    flowGroups,
    sidebarPrefs,
    groupChats,
    flows,
    schedules,
    effectiveAcl,
    hostCapabilities,
    hostSummary,
    language,
  ]);

  // Also persist redacted Unified Inbox updates when inbox.changed arrives while live.
  useEffect(() => {
    return useAttentionStore.subscribe((state, prev) => {
      const hostId = activeHostRef.current?.hostId;
      if (!hostId || hydrationStateRef.current !== 'live') return;
      if (state.unifiedInboxByHost[hostId] === prev.unifiedInboxByHost[hostId]) return;
      metaPersister.schedule(hostId, () => {
        if (activeHostRef.current?.hostId !== hostId || hydrationStateRef.current !== 'live') return null;
        return buildWorkspaceMetaPatch({
          bots: useRosterStore.getState().bots,
          botGroups: useRosterStore.getState().botGroups,
          flowGroups: useFlowStore.getState().flowGroups,
          sidebarPrefs: useRosterStore.getState().sidebarPrefs,
          groupChats: useRosterStore.getState().groupChats,
          flows: useFlowStore.getState().flows,
          schedules: useFlowStore.getState().schedules,
          effectiveAcl: useHostSessionStore.getState().effectiveAcl,
          hostCapabilities: useHostSessionStore.getState().hostCapabilities,
          hostSummary: useHostSessionStore.getState().hostSummary,
          inboxSnapshot: useAttentionStore.getState().unifiedInboxByHost[hostId] ?? null,
          language: languageRef.current,
        });
      });
    });
  }, []);

  const toggleSidebarPin = useCallback(
    async (kind: 'bot' | 'group' | 'flow', id: string) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      const next = await rpc.invoke<MobileSidebarPrefs>('sidebarPrefs.togglePin', { ref: { kind, id } });
      if (next) setSidebarPrefs(next);
    },
    [getActiveRpc],
  );

  const setSidebarSortMode = useCallback(
    async (mode: 'recent' | 'manual') => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      const next = await rpc.invoke<MobileSidebarPrefs>('sidebarPrefs.setSortMode', { sortMode: mode });
      if (next) setSidebarPrefs(next);
    },
    [getActiveRpc],
  );

  const reorderSidebarItems = useCallback(
    async (itemOrder: MobileSidebarItemRef[]) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      const next = await rpc.invoke<MobileSidebarPrefs>('sidebarPrefs.reorder', { itemOrder });
      if (next) setSidebarPrefs(next);
    },
    [getActiveRpc],
  );

  const assignBotGroup = useCallback(
    async (ref: { kind: 'bot' | 'group'; id: string }, groupId: string | null) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      await rpc.invoke('botGroups.assign', { ref, groupId });
      await refreshWorkspace();
    },
    [getActiveRpc, refreshWorkspace],
  );

  const createBotGroup = useCallback(
    async (
      name: string,
      initialMembers?: Array<{ kind: 'bot' | 'group'; id: string }>,
    ): Promise<MobileBotGroup | undefined> => {
      const rpc = getActiveRpc();
      if (!rpc) return undefined;
      const created = await rpc.invoke<MobileBotGroup>('botGroups.create', {
        name,
        ...(initialMembers?.length ? { initialMembers } : {}),
      });
      const [groups, botsList, groupChatsList] = await Promise.all([
        rpc.invoke<MobileBotGroup[]>('botGroups.list', {}).catch(() => null),
        chatCtrlRef.current?.listBots().catch(() => null) ?? Promise.resolve(null),
        rpc.invoke<MobileGroupChat[]>('groupChats.list', {}).catch(() => null),
      ]);
      if (Array.isArray(groups)) setBotGroups(groups);
      if (botsList) setBots(botsList);
      if (Array.isArray(groupChatsList)) setGroupChats(groupChatsList);
      return created;
    },
    [getActiveRpc],
  );

  const renameBotGroup = useCallback(
    async (id: string, name: string, expectedVersion: number) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      await rpc.invoke('botGroups.rename', { id, name, expectedVersion });
      const groups = await rpc.invoke<MobileBotGroup[]>('botGroups.list', {}).catch(() => null);
      if (Array.isArray(groups)) setBotGroups(groups);
    },
    [getActiveRpc],
  );

  const reorderBotGroups = useCallback(
    async (orderedIds: string[]) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      const updated = await rpc.invoke<MobileBotGroup[]>('botGroups.reorder', { orderedIds });
      if (Array.isArray(updated)) setBotGroups(updated);
    },
    [getActiveRpc],
  );

  const deleteBotGroup = useCallback(
    async (id: string, expectedVersion: number) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      await rpc.invoke('botGroups.delete', { id, expectedVersion });
      const [groups, botsList, groupChatsList] = await Promise.all([
        rpc.invoke<MobileBotGroup[]>('botGroups.list', {}).catch(() => null),
        chatCtrlRef.current?.listBots().catch(() => null) ?? Promise.resolve(null),
        rpc.invoke<MobileGroupChat[]>('groupChats.list', {}).catch(() => null),
      ]);
      if (Array.isArray(groups)) setBotGroups(groups);
      if (botsList) setBots(botsList);
      if (Array.isArray(groupChatsList)) setGroupChats(groupChatsList);
    },
    [getActiveRpc],
  );

  const assignFlowGroup = useCallback(
    async (flowId: string, groupId: string | null) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      await rpc.invoke('flowGroups.assign', { flowId, groupId });
      await refreshWorkspace();
    },
    [getActiveRpc, refreshWorkspace],
  );

  const createFlowGroup = useCallback(
    async (name: string, initialFlowIds?: string[]): Promise<MobileFlowGroup | undefined> => {
      const rpc = getActiveRpc();
      if (!rpc) return undefined;
      const created = await rpc.invoke<MobileFlowGroup>('flowGroups.create', {
        name,
        ...(initialFlowIds?.length ? { initialFlowIds } : {}),
      });
      const [groups, overview] = await Promise.all([
        rpc.invoke<MobileFlowGroup[]>('flowGroups.list', {}).catch(() => null),
        flowCtrlRef.current?.listOverview().catch(() => null) ?? Promise.resolve(null),
      ]);
      if (Array.isArray(groups)) setFlowGroups(groups);
      if (overview) {
        setFlows(overview.flows);
        setSchedules(overview.schedules);
      }
      return created;
    },
    [getActiveRpc],
  );

  const renameFlowGroup = useCallback(
    async (groupId: string, name: string, expectedVersion: number) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      await rpc.invoke('flowGroups.rename', { groupId, name, expectedVersion });
      const groups = await rpc.invoke<MobileFlowGroup[]>('flowGroups.list', {}).catch(() => null);
      if (Array.isArray(groups)) setFlowGroups(groups);
    },
    [getActiveRpc],
  );

  const reorderFlowGroups = useCallback(
    async (groupIds: string[]) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      const updated = await rpc.invoke<MobileFlowGroup[]>('flowGroups.reorder', { groupIds });
      if (Array.isArray(updated)) setFlowGroups(updated);
    },
    [getActiveRpc],
  );

  const deleteFlowGroup = useCallback(
    async (groupId: string, expectedVersion?: number) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      await rpc.invoke('flowGroups.delete', {
        groupId,
        ...(typeof expectedVersion === 'number' ? { expectedVersion } : {}),
      });
      const [groups, overview] = await Promise.all([
        rpc.invoke<MobileFlowGroup[]>('flowGroups.list', {}).catch(() => null),
        flowCtrlRef.current?.listOverview().catch(() => null) ?? Promise.resolve(null),
      ]);
      if (Array.isArray(groups)) setFlowGroups(groups);
      if (overview) {
        setFlows(overview.flows);
        setSchedules(overview.schedules);
      }
    },
    [getActiveRpc],
  );

  const loadGroupConversation = useCallback(
    async (groupChatId: string, requestedSessionId?: string): Promise<string | undefined> => {
      const rpc = getActiveRpc();
      if (!rpc) return requestedSessionId ?? groupSessionsByChatRef.current[groupChatId]?.[0]?.id;
      const sessions = await rpc.invoke<MobileGroupSession[]>('groupChats.sessions.list', {
        groupChatId,
        includeArchived: true,
      });
      setProjectedGroupSessions(groupChatId, sessions);
      const target =
        (requestedSessionId ? sessions.find((s) => s.id === requestedSessionId) : undefined) ??
        sessions.find((s) => !s.archived) ??
        sessions[0];
      if (!target) return undefined;
      activeGroupSessionRef.current.set(groupChatId, target.id);
      const page = await rpc.invoke<{ items: MobileGroupMessage[] }>('groupChats.messages.page', {
        groupChatId,
        groupSessionId: target.id,
        limit: 80,
      });
      const items = page?.items ?? [];
      setProjectedGroupMessages(target.id, items);
      if (activeHostRef.current) {
        const currentHostId = activeHostRef.current.hostId;
        runPageCacheWrite(currentHostId, () =>
          workspaceCache.saveGroupSessionSnapshot(currentHostId, {
            groupChatId,
            sessionId: target.id,
            title: target.title,
            updatedAt: Date.now(),
            messages: toCacheableGroupMessages(items),
          }),
        );
      }
      void rpc.subscribe([`group:${groupChatId}:sessions`]).catch(() => {});
      return target.id;
    },
    [getActiveRpc, runPageCacheWrite, setProjectedGroupMessages, setProjectedGroupSessions],
  );

  const sendGroupMessage = useCallback(
    async (
      groupChatId: string,
      sessionId: string | undefined,
      text: string,
      replyToMessageId?: string,
      contextRefs?: StructuredContextRef[],
    ) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      const reqId = `mob_grp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const res = await rpc.invoke<{ groupSessionId: string; roundId?: string; runIds?: string[] }>('groupChats.send', {
        groupChatId,
        groupSessionId: sessionId,
        requestId: reqId,
        text,
        ...(replyToMessageId ? { replyToMessageId } : {}),
        ...(contextRefs?.length ? { contextRefs } : {}),
      });
      const targetSid = res?.groupSessionId ?? sessionId;
      if (targetSid && Array.isArray(res?.runIds) && res.runIds.length > 0) {
        await registerGroupRunStreams(rpc, groupChatId, targetSid, res.runIds, res.roundId);
      }
      await loadGroupConversation(groupChatId, targetSid);
    },
    [getActiveRpc, loadGroupConversation, registerGroupRunStreams],
  );

  const submitA2uiAction = useCallback(
    async (input: A2uiSurfaceActionInput) => {
      const hostId = activeHostRef.current?.hostId;
      const attCtrl = hostId ? attentionCtrlsByHostRef.current.get(hostId) : undefined;
      const rpc = getActiveRpc();
      if (!attCtrl || !rpc) {
        throw new RemoteProtocolError('HOST_OFFLINE');
      }
      const blockId = input.blockId ?? input.surfaceId ?? '';
      const payload = formatMobileA2uiActionMessage(input);

      if (input.botId && input.sessionId) {
        if (!chatCtrlRef.current) throw new RemoteProtocolError('HOST_OFFLINE');
        await sendBotMessage(input.botId, input.sessionId, payload);
        if (!blockId.startsWith('md-a2ui-')) {
          await attCtrl.submitA2uiAction(input).catch(() => {});
        }
        await loadBotConversation(input.botId, input.sessionId).catch(() => {});
        return;
      }

      if (input.groupChatId && input.groupSessionId) {
        await sendGroupMessage(input.groupChatId, input.groupSessionId, payload);
        if (!blockId.startsWith('md-a2ui-')) {
          await attCtrl.submitA2uiAction(input).catch(() => {});
        }
        await loadGroupConversation(input.groupChatId, input.groupSessionId).catch(() => {});
        return;
      }

      // Run-only fallback: inspect the run first so BOT/Group runs always dispatch BEFORE locking DB state.
      if (input.runId) {
        const inspected = await rpc
          .invoke<MobileRunInspectDetail>('runs.get', { runId: input.runId })
          .catch(() => null);
        const req = inspected?.request;
        if (req?.trigger === 'group_message' && req.target?.groupChatId && req.target?.groupSessionId) {
          await sendGroupMessage(req.target.groupChatId, req.target.groupSessionId, payload);
          if (!blockId.startsWith('md-a2ui-')) {
            await attCtrl.submitA2uiAction(input).catch(() => {});
          }
          await loadGroupConversation(req.target.groupChatId, req.target.groupSessionId).catch(() => {});
          return;
        }
        if (req?.executor?.kind === 'bot' && req.executor.id && req.target?.sessionId) {
          if (!chatCtrlRef.current) throw new RemoteProtocolError('HOST_OFFLINE');
          await sendBotMessage(req.executor.id, req.target.sessionId, payload);
          if (!blockId.startsWith('md-a2ui-')) {
            await attCtrl.submitA2uiAction(input).catch(() => {});
          }
          await loadBotConversation(req.executor.id, req.target.sessionId).catch(() => {});
          return;
        }
      }

      if (!blockId.startsWith('md-a2ui-')) {
        await attCtrl.submitA2uiAction(input);
      }
    },
    [getActiveRpc, loadBotConversation, loadGroupConversation, sendBotMessage, sendGroupMessage],
  );

  const cancelGroupRound = useCallback(
    async (roundId: string) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      await rpc.invoke('groupChats.cancelRound', { roundId });
    },
    [getActiveRpc],
  );

  const cancelGroupMemberRun = useCallback(
    async (runId: string) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      await rpc.invoke('groupChats.cancelMemberRun', { runId });
      clearRunTarget(runId);
    },
    [clearRunTarget, getActiveRpc],
  );

  const createGroupChat = useCallback(
    async (input: {
      name: string;
      memberBotIds: string[];
      leadBotId?: string;
      defaultResponder: 'lead' | 'mentions_only';
      groupId?: string;
      instructions?: string;
    }): Promise<MobileGroupChat | undefined> => {
      const rpc = getActiveRpc();
      if (!rpc) return undefined;
      const created = await rpc.invoke<MobileGroupChat>('groupChats.save', input);
      const list = await rpc.invoke<MobileGroupChat[]>('groupChats.list', {}).catch(() => null);
      if (Array.isArray(list)) setGroupChats(list);
      return created;
    },
    [getActiveRpc],
  );

  const createGroupChatFromBot = useCallback(
    async (input: {
      sourceBotId: string;
      sourceSessionId?: string;
      memberBotIds: string[];
      name: string;
      defaultResponder: 'lead' | 'mentions_only';
      groupId?: string;
      instructions?: string;
      includeRecentSummary: boolean;
    }): Promise<MobileGroupChat | undefined> => {
      const rpc = getActiveRpc();
      if (!rpc) return undefined;
      const res = await rpc.invoke<{ groupChat: MobileGroupChat; session?: MobileGroupSession }>(
        'groupChats.createFromBot',
        input,
      );
      const list = await rpc.invoke<MobileGroupChat[]>('groupChats.list', {}).catch(() => null);
      if (Array.isArray(list)) setGroupChats(list);
      return res?.groupChat;
    },
    [getActiveRpc],
  );

  const updateGroupChat = useCallback(
    async (
      groupChatId: string,
      expectedVersion: number,
      patch: {
        name?: string;
        instructions?: string;
        defaultResponder?: 'lead' | 'mentions_only';
        groupId?: string | null;
      },
    ) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      await rpc.invoke('groupChats.save', { id: groupChatId, expectedVersion, ...patch });
      const list = await rpc.invoke<MobileGroupChat[]>('groupChats.list', {}).catch(() => null);
      if (Array.isArray(list)) setGroupChats(list);
    },
    [getActiveRpc],
  );

  const updateGroupChatMembers = useCallback(
    async (
      groupChatId: string,
      expectedVersion: number,
      patch: { addBotIds?: string[]; removeBotIds?: string[]; leadBotId?: string },
    ) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      await rpc.invoke('groupChats.updateMembers', { groupChatId, expectedVersion, ...patch });
      const list = await rpc.invoke<MobileGroupChat[]>('groupChats.list', {}).catch(() => null);
      if (Array.isArray(list)) setGroupChats(list);
      const activeSid = activeGroupSessionRef.current.get(groupChatId);
      if (activeSid) {
        void loadGroupConversation(groupChatId, activeSid).catch(() => {});
      }
    },
    [getActiveRpc, loadGroupConversation],
  );

  const archiveGroupChat = useCallback(
    async (groupChatId: string, expectedVersion: number) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      await rpc.invoke('groupChats.archive', { groupChatId, expectedVersion });
      const list = await rpc.invoke<MobileGroupChat[]>('groupChats.list', {}).catch(() => null);
      if (Array.isArray(list)) setGroupChats(list);
    },
    [getActiveRpc],
  );

  const restoreGroupChat = useCallback(
    async (groupChatId: string, expectedVersion: number) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      await rpc.invoke('groupChats.restore', { groupChatId, expectedVersion });
      const list = await rpc.invoke<MobileGroupChat[]>('groupChats.list', {}).catch(() => null);
      if (Array.isArray(list)) setGroupChats(list);
    },
    [getActiveRpc],
  );

  const createGroupSession = useCallback(
    async (groupChatId: string, title?: string): Promise<MobileGroupSession | undefined> => {
      const rpc = getActiveRpc();
      if (!rpc) return undefined;
      const created = await rpc.invoke<MobileGroupSession>('groupChats.sessions.create', {
        groupChatId,
        ...(title ? { title } : {}),
      });
      if (created) {
        setGroupSessionsByChat((prev) => ({
          ...prev,
          [groupChatId]: [created, ...(prev[groupChatId] ?? []).filter((s) => s.id !== created.id)],
        }));
        setGroupMessagesBySession((prev) => ({ ...prev, [created.id]: [] }));
        activeGroupSessionRef.current.set(groupChatId, created.id);
      }
      return created;
    },
    [getActiveRpc],
  );

  const renameGroupSession = useCallback(
    async (groupChatId: string, groupSessionId: string, title: string) => {
      const rpc = getActiveRpc();
      const trimmed = title.trim();
      if (!rpc || !trimmed) return;
      await rpc.invoke('groupChats.sessions.rename', { groupChatId, groupSessionId, title: trimmed });
      setGroupSessionsByChat((prev) => ({
        ...prev,
        [groupChatId]: (prev[groupChatId] ?? []).map((s) => (s.id === groupSessionId ? { ...s, title: trimmed } : s)),
      }));
    },
    [getActiveRpc],
  );

  const setGroupSessionPinned = useCallback(
    async (groupChatId: string, groupSessionId: string, pinned: boolean) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      await rpc.invoke('groupChats.sessions.setPinned', { groupChatId, groupSessionId, pinned });
      setGroupSessionsByChat((prev) => ({
        ...prev,
        [groupChatId]: (prev[groupChatId] ?? []).map((s) =>
          s.id === groupSessionId
            ? {
                ...s,
                pinned,
                runtimeSummary: s.runtimeSummary ? { ...s.runtimeSummary, pinned } : s.runtimeSummary,
              }
            : s,
        ),
      }));
    },
    [getActiveRpc],
  );

  const markGroupSessionRead = useCallback(
    async (groupChatId: string, groupSessionId: string) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      await rpc.invoke('groupChats.sessions.markRead', { groupChatId, groupSessionId }).catch(() => {});
      setGroupSessionsByChat((prev) => ({
        ...prev,
        [groupChatId]: (prev[groupChatId] ?? []).map((s) =>
          s.id === groupSessionId && s.runtimeSummary?.unreadDone
            ? {
                ...s,
                runtimeSummary: {
                  ...s.runtimeSummary,
                  unreadDone: false,
                  state: s.runtimeSummary.state === 'unread_done' ? 'idle' : s.runtimeSummary.state,
                },
              }
            : s,
        ),
      }));
    },
    [getActiveRpc],
  );

  const archiveGroupSession = useCallback(
    async (groupChatId: string, groupSessionId: string) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      await rpc.invoke('groupChats.sessions.archive', { groupChatId, groupSessionId });
      setGroupSessionsByChat((prev) => ({
        ...prev,
        [groupChatId]: (prev[groupChatId] ?? []).map((s) => (s.id === groupSessionId ? { ...s, archived: true } : s)),
      }));
    },
    [getActiveRpc],
  );

  const restoreGroupSession = useCallback(
    async (groupChatId: string, groupSessionId: string) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      await rpc.invoke('groupChats.sessions.restore', { groupChatId, groupSessionId });
      setGroupSessionsByChat((prev) => ({
        ...prev,
        [groupChatId]: (prev[groupChatId] ?? []).map((s) => (s.id === groupSessionId ? { ...s, archived: false } : s)),
      }));
    },
    [getActiveRpc],
  );

  const deleteGroupSession = useCallback(
    async (groupChatId: string, groupSessionId: string) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      await rpc.invoke('groupChats.sessions.delete', {
        groupChatId,
        groupSessionId,
        confirmed: true,
        confirmedHighRisk: true,
      });
      setGroupSessionsByChat((prev) => ({
        ...prev,
        [groupChatId]: (prev[groupChatId] ?? []).filter((s) => s.id !== groupSessionId),
      }));
    },
    [getActiveRpc],
  );

  const retryGroupMemberRun = useCallback(
    async (runId: string) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      const reqId = `mob_grp_retry_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const res = await rpc.invoke<{ groupChatId: string; groupSessionId: string; roundId?: string; runId?: string }>(
        'groupChats.retry',
        { runId, requestId: reqId },
      );
      if (res?.runId && res.groupChatId && res.groupSessionId) {
        await registerGroupRunStreams(rpc, res.groupChatId, res.groupSessionId, [res.runId], res.roundId);
      }
    },
    [getActiveRpc, registerGroupRunStreams],
  );

  const getGroupRound = useCallback(
    async (roundId: string): Promise<MobileGroupRound | null> => {
      const rpc = getActiveRpc();
      if (!rpc) return null;
      return rpc.invoke<MobileGroupRound>('groupChats.rounds.get', { roundId }).catch(() => null);
    },
    [getActiveRpc],
  );

  const listControlActions = useCallback(
    async (params: { botId?: string; sessionId?: string; runId?: string }): Promise<MobileControlActionRecord[]> => {
      const rpc = getActiveRpc();
      if (!rpc) return [];
      const res = await rpc.invoke<MobileControlActionRecord[]>('controlActions.list', params).catch(() => []);
      return Array.isArray(res) ? res : [];
    },
    [getActiveRpc],
  );

  const undoControlAction = useCallback(
    async (actionId: string) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      await rpc.invoke('controlActions.undo', { actionId });
      void refreshWorkspace().catch(() => {});
    },
    [getActiveRpc, refreshWorkspace],
  );

  const listBotMemory = useCallback(
    async (
      botId: string,
      query?: string,
      statusFilter?: 'active' | 'paused' | 'retired' | 'all',
    ): Promise<{ items: MobileMemoryItem[]; budget: MobileMemoryBudget | null }> => {
      const rpc = getActiveRpc();
      if (!rpc) return { items: [], budget: null };
      const listInput = statusFilter
        ? { botId, ...(query ? { query } : {}), statusFilter }
        : { botId, ...(query ? { query } : {}) };
      const [items, budget] = await Promise.all([
        query
          ? rpc.invoke<MobileMemoryItem[]>('memory.search', listInput)
          : rpc.invoke<MobileMemoryItem[]>('memory.list', listInput),
        rpc.invoke<MobileMemoryBudget>('memory.budget', { botId }).catch(() => null),
      ]);
      return {
        items: Array.isArray(items) ? items : [],
        budget,
      };
    },
    [getActiveRpc],
  );

  const listBotFollowUps = useCallback(
    async (botId: string): Promise<MobileFollowUpRecord[]> => {
      const rpc = getActiveRpc();
      if (!rpc) return [];
      const res = await rpc.invoke<MobileFollowUpRecord[]>('followUps.list', { botId }).catch(() => []);
      return Array.isArray(res) ? res : [];
    },
    [getActiveRpc],
  );

  const respondFollowUp = useCallback(
    async (botId: string, followUp: MobileFollowUpRecord, text: string) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      const reqId = `mob_fu_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const res = await rpc.invoke<{ runId?: string }>('followUps.respond', {
        botId,
        id: followUp.id,
        expectedVersion: followUp.version,
        requestId: reqId,
        text,
      });
      if (res?.runId) {
        registerRunTarget(res.runId, { kind: 'bot', botId, sessionId: followUp.sessionId });
        void rpc.subscribe([`run:${res.runId}`]).catch(() => {});
      }
    },
    [getActiveRpc, registerRunTarget],
  );

  const ignoreFollowUp = useCallback(
    async (botId: string, followUp: MobileFollowUpRecord) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      await rpc.invoke('followUps.ignore', {
        botId,
        id: followUp.id,
        expectedVersion: followUp.version,
      });
    },
    [getActiveRpc],
  );

  const closeFollowUp = useCallback(
    async (botId: string, followUp: MobileFollowUpRecord) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      await rpc.invoke('followUps.close', {
        botId,
        id: followUp.id,
        expectedVersion: followUp.version,
      });
    },
    [getActiveRpc],
  );

  const getConversationContext = useCallback(
    async (botId: string, sessionId?: string): Promise<MobileSessionContextSnapshot | null> => {
      const rpc = getActiveRpc();
      if (!rpc) return null;
      const raw = await rpc
        .invoke<Record<string, unknown>>('conversations.context', {
          botId,
          ...(sessionId ? { sessionId } : {}),
        })
        .catch(() => null);
      if (!raw || typeof raw !== 'object') return null;
      const usedTokens = typeof raw.usedTokens === 'number' ? raw.usedTokens : 0;
      const windowTokens = typeof raw.windowTokens === 'number' ? raw.windowTokens : 0;
      const percent =
        typeof raw.percent === 'number'
          ? Math.round(raw.percent)
          : windowTokens > 0
            ? Math.min(100, Math.round((usedTokens / windowTokens) * 100))
            : 0;
      return {
        usedTokens,
        windowTokens,
        percent,
        messageCount: typeof raw.messageCount === 'number' ? raw.messageCount : undefined,
        compactionCount: typeof raw.compactionCount === 'number' ? raw.compactionCount : undefined,
        recommendedCompact: Boolean(raw.recommendedCompact),
      };
    },
    [getActiveRpc],
  );

  const compactConversation = useCallback(
    async (botId: string, sessionId: string) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      await rpc.invoke('conversations.compact', { botId, sessionId });
      await loadBotConversation(botId, sessionId).catch(() => {});
    },
    [getActiveRpc, loadBotConversation],
  );

  const forkConversation = useCallback(
    async (
      botId: string,
      sessionId: string,
      fromMessageId: string,
      title?: string,
    ): Promise<MobileConversationItem | undefined> => {
      const rpc = getActiveRpc();
      if (!rpc) return undefined;
      const created = await rpc.invoke<MobileConversationItem>('conversations.fork', {
        botId,
        sessionId,
        fromMessageId,
        ...(title ? { title } : {}),
      });
      if (created) {
        setConversationsByBot((prev) => ({
          ...prev,
          [botId]: [created, ...(prev[botId] ?? []).filter((c) => c.id !== created.id)],
        }));
      }
      return created;
    },
    [getActiveRpc],
  );

  const listArchivedConversations = useCallback(
    async (botId: string): Promise<MobileConversationItem[]> => {
      const rpc = getActiveRpc();
      if (!rpc) return [];
      const rows = await rpc
        .invoke<MobileConversationItem[]>('conversations.list', { botId, includeArchived: true })
        .catch(() => []);
      return Array.isArray(rows) ? rows.filter((c) => c.archived) : [];
    },
    [getActiveRpc],
  );

  const restoreConversation = useCallback(
    async (botId: string, sessionId: string, expectedVersion?: number) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      let version = expectedVersion;
      if (typeof version !== 'number') {
        const archived = await rpc
          .invoke<MobileConversationItem[]>('conversations.list', { botId, includeArchived: true })
          .catch(() => []);
        const match = Array.isArray(archived) ? archived.find((c) => c.id === sessionId) : undefined;
        if (typeof match?.version === 'number') version = match.version;
      }
      await rpc.invoke('conversations.restore', {
        botId,
        sessionId,
        ...(typeof version === 'number' ? { expectedVersion: version } : {}),
      });
      const convs = await chatCtrlRef.current?.listConversations(botId).catch(() => null);
      if (convs) {
        setConversationsByBot((prev) => ({ ...prev, [botId]: convs }));
      }
    },
    [getActiveRpc],
  );

  const previewRewind = useCallback(
    async (botId: string, sessionId: string, targetMessageId: string): Promise<MobileRewindPreview | null> => {
      const rpc = getActiveRpc();
      if (!rpc) return null;
      return rpc.invoke<MobileRewindPreview>('conversations.rewindPreview', {
        botId,
        sessionId,
        targetMessageId,
      });
    },
    [getActiveRpc],
  );

  const commitRewind = useCallback(
    async (botId: string, sessionId: string, targetMessageId: string) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      await rpc.invoke('conversations.rewindCommit', {
        botId,
        sessionId,
        targetMessageId,
        restoreFiles: true,
        confirmedHighRisk: true,
      });
      await loadBotConversation(botId, sessionId).catch(() => {});
    },
    [getActiveRpc, loadBotConversation],
  );

  const inspectRunDetail = useCallback(
    async (runId: string, options?: { throwOnError?: boolean }): Promise<MobileRunInspectDetail | null> => {
      const rpc = getActiveRpc();
      if (!rpc) {
        if (options?.throwOnError) {
          throw new Error('NOT_CONNECTED');
        }
        return null;
      }
      if (options?.throwOnError) {
        return rpc.invoke<MobileRunInspectDetail>('runs.get', { runId });
      }
      return rpc.invoke<MobileRunInspectDetail>('runs.get', { runId }).catch(() => null);
    },
    [getActiveRpc],
  );

  const searchGlobal = useCallback(
    async (query: string, limit = 30): Promise<MobileGlobalSearchHit[]> => {
      const rpc = getActiveRpc();
      const q = query.trim();
      if (!rpc || !q) return [];
      const res = await rpc.invoke<unknown>('search.global', { query: q, limit });
      if (Array.isArray(res)) return res as MobileGlobalSearchHit[];
      if (res && typeof res === 'object' && Array.isArray((res as { items?: unknown }).items)) {
        return (res as { items: MobileGlobalSearchHit[] }).items;
      }
      return [];
    },
    [getActiveRpc],
  );

  const listLibrary = useCallback(
    async (params: MobileLibraryListParams = {}): Promise<MobileLibraryListResponse> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      return listRemoteLibrary(rpc, params);
    },
    [getActiveRpc],
  );

  const getLibraryItem = useCallback(
    async (itemId: string): Promise<MobileLibraryItem> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      return getRemoteLibraryItem(rpc, itemId);
    },
    [getActiveRpc],
  );

  const previewLibraryItem = useCallback(
    async (itemId: string, sheet?: string): Promise<MobileLibraryPreviewPayload> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      return previewRemoteLibraryItem(rpc, itemId, sheet);
    },
    [getActiveRpc],
  );

  const stageLibraryItemToBot = useCallback(
    async (itemId: string, botId: string): Promise<MobileLibraryStageToTargetResult> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      return stageRemoteLibraryToBot(rpc, itemId, botId);
    },
    [getActiveRpc],
  );

  const getUsageSummary = useCallback(
    async (range: 'today' | '7d' | '30d' | 'all' = '7d'): Promise<MobileUsageSummary | null> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      return rpc.invoke<MobileUsageSummary>('usage.summary', { range });
    },
    [getActiveRpc],
  );

  const getUsageBreakdown = useCallback(
    async (
      range: 'today' | '7d' | '30d' | 'all' = '7d',
    ): Promise<{ model: MobileUsageBreakdownRow[]; executor: MobileUsageBreakdownRow[] }> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      const raw = await rpc.invoke<Record<string, unknown>>('usage.breakdown', { range });
      return {
        model: normalizeUsageBreakdownRows(raw?.model),
        executor: normalizeUsageBreakdownRows(raw?.executor),
      };
    },
    [getActiveRpc],
  );

  const getUsageQuotas = useCallback(
    async (forceRefresh = false): Promise<MobileUsageQuotasResult | null> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      return rpc.invoke<MobileUsageQuotasResult>('usage.quotas', { forceRefresh });
    },
    [getActiveRpc],
  );

  const listMcpServers = useCallback(async (): Promise<MobileMcpServerSummary[]> => {
    const rpc = getActiveRpc();
    if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
    const res = await rpc.invoke<unknown>('tools.list', {});
    return Array.isArray(res) ? (res as MobileMcpServerSummary[]) : [];
  }, [getActiveRpc]);

  const listChannels = useCallback(async (): Promise<MobileChannelSummary[]> => {
    const rpc = getActiveRpc();
    if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
    const res = await rpc.invoke<unknown>('channels.list', {});
    return Array.isArray(res) ? (res as MobileChannelSummary[]) : [];
  }, [getActiveRpc]);

  const listMcpOptOuts = useCallback(
    async (botId?: string): Promise<MobileMcpOptOut[]> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      const res = await rpc.invoke<unknown>('tools.listOptOuts', botId ? { executor: { kind: 'bot', id: botId } } : {});
      return Array.isArray(res) ? (res as MobileMcpOptOut[]) : [];
    },
    [getActiveRpc],
  );

  const setMcpServerEnabled = useCallback(
    async (
      serverId: string,
      enabled: boolean,
      expectedVersion: number,
    ): Promise<MobileMcpServerSummary | undefined> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      return rpc.invoke<MobileMcpServerSummary>('tools.setEnabled', {
        id: serverId,
        enabled,
        expectedVersion,
        confirmedHighRisk: true,
      });
    },
    [getActiveRpc],
  );

  const bindMcpServerToBot = useCallback(
    async (botId: string, serverId: string) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      await rpc.invoke('tools.bindServer', {
        executor: { kind: 'bot', id: botId },
        serverId,
        confirmedHighRisk: true,
      });
    },
    [getActiveRpc],
  );

  const unbindMcpServerFromBot = useCallback(
    async (botId: string, serverId: string) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      await rpc.invoke('tools.unbindServer', {
        executor: { kind: 'bot', id: botId },
        serverId,
        confirmedHighRisk: true,
      });
    },
    [getActiveRpc],
  );

  const listSkills = useCallback(async (): Promise<MobileSkillSummary[]> => {
    const rpc = getActiveRpc();
    if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
    const res = await rpc.invoke<unknown>('skills.list', {});
    return Array.isArray(res) ? (res as MobileSkillSummary[]) : [];
  }, [getActiveRpc]);

  const listSystemSkills = useCallback(async (): Promise<MobileSkillSummary[]> => {
    const rpc = getActiveRpc();
    if (!rpc) return [];
    try {
      const res = await rpc.invoke<unknown>('skills.listSystem', {});
      return Array.isArray(res) ? (res as MobileSkillSummary[]) : [];
    } catch {
      // Older hosts without `skills.listSystem` degrade gracefully to an empty built-in list.
      return [];
    }
  }, [getActiveRpc]);

  const listSkillsForExecutor = useCallback(
    async (botId: string): Promise<MobileExecutorSkillsPayload> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      try {
        const res = await rpc.invoke<unknown>('skills.listForExecutor', {
          executor: { kind: 'bot', id: botId },
        });
        if (res && typeof res === 'object' && 'globalSkills' in res) {
          const payload = res as Partial<MobileExecutorSkillsPayload>;
          return {
            globalSkills: Array.isArray(payload.globalSkills) ? payload.globalSkills : [],
            workspaceSkills: Array.isArray(payload.workspaceSkills) ? payload.workspaceSkills : [],
            systemSkills: Array.isArray(payload.systemSkills) ? payload.systemSkills : [],
          };
        }
      } catch {
        // Older host versions without `skills.listForExecutor` gracefully fall back to `skills.list`.
      }
      const globalSkills = await listSkills();
      return { globalSkills, workspaceSkills: [], systemSkills: [] };
    },
    [getActiveRpc, listSkills],
  );

  const inspectSkill = useCallback(
    async (skillId: string, executor?: { kind: 'bot' | 'flow'; id: string }): Promise<MobileSkillDetail | null> => {
      const rpc = getActiveRpc();
      if (!rpc) return null;
      try {
        const res = await rpc.invoke<unknown>('skills.inspect', {
          id: skillId,
          ...(executor ? { executor } : {}),
        });
        if (res && typeof res === 'object' && typeof (res as { content?: unknown }).content === 'string') {
          return res as MobileSkillDetail;
        }
        return null;
      } catch {
        return null;
      }
    },
    [getActiveRpc],
  );

  const setSkillEnabled = useCallback(
    async (skillId: string, enabled: boolean, expectedVersion: number): Promise<MobileSkillSummary | undefined> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      return rpc.invoke<MobileSkillSummary>('skills.setEnabled', {
        id: skillId,
        enabled,
        expectedVersion,
        confirmedHighRisk: true,
      });
    },
    [getActiveRpc],
  );

  const bindSkillToBot = useCallback(
    async (botId: string, skillId: string) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      await rpc.invoke('skills.bind', {
        skillId,
        executor: { kind: 'bot', id: botId },
        confirmedHighRisk: true,
      });
    },
    [getActiveRpc],
  );

  const unbindSkillFromBot = useCallback(
    async (botId: string, skillId: string) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      await rpc.invoke('skills.unbind', {
        skillId,
        executor: { kind: 'bot', id: botId },
        confirmedHighRisk: true,
      });
    },
    [getActiveRpc],
  );

  const listWorkspaceTree = useCallback(
    async (
      botId: string,
      query?: string,
    ): Promise<{ roots: string[]; items: MobileWorkspaceTreeEntry[]; truncated: boolean }> => {
      const rpc = getActiveRpc();
      if (!rpc) return { roots: [], items: [], truncated: false };
      const res = await rpc.invoke<{ roots?: string[]; items?: MobileWorkspaceTreeEntry[]; truncated?: boolean }>(
        'workspace.tree',
        { botId, ...(query?.trim() ? { query: query.trim() } : {}) },
      );
      return {
        roots: Array.isArray(res?.roots) ? res.roots : [],
        items: Array.isArray(res?.items) ? res.items : [],
        truncated: res?.truncated === true,
      };
    },
    [getActiveRpc],
  );

  const fetchModelReadiness = useCallback(async (): Promise<MobileModelReadinessSummary | null> => {
    const rpc = getActiveRpc();
    if (!rpc) return null;
    try {
      return await rpc.invoke<MobileModelReadinessSummary>('models.readinessSummary', {
        language: languageRef.current,
      });
    } catch {
      return null;
    }
  }, [getActiveRpc]);

  const fetchOnboardingTemplates = useCallback(async (): Promise<MobileBotTemplate[]> => {
    const rpc = getActiveRpc();
    const lang = languageRef.current;
    if (!rpc) return fallbackMobileBotTemplates(lang);
    try {
      const res = await rpc.invoke<{ bots?: MobileBotTemplate[] }>('onboarding.templates', { language: lang });
      return Array.isArray(res?.bots) && res.bots.length > 0 ? res.bots : fallbackMobileBotTemplates(lang);
    } catch {
      return fallbackMobileBotTemplates(lang);
    }
  }, [getActiveRpc]);

  const connectHostFreeOpenCode = useCallback(async (): Promise<void> => {
    const rpc = getActiveRpc();
    if (!rpc) return;
    await rpc.invoke('models.connectFreeOpenCode', {});
    await refreshWorkspace();
  }, [getActiveRpc, refreshWorkspace]);

  const openDesktopSettings = useCallback(
    async (route = 'settings/models'): Promise<void> => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      await rpc.invoke('remote.openDesktopSettings', { route });
    },
    [getActiveRpc],
  );

  const planOnboardingBlueprint = useCallback(
    async (input: {
      prompt: string;
      preferredKind?: 'auto' | 'bot' | 'flow';
    }): Promise<{ blueprint: MobileOnboardingBlueprint; fallbackReason?: string } | null> => {
      const rpc = getActiveRpc();
      if (!rpc) return null;
      return rpc.invoke<{ blueprint: MobileOnboardingBlueprint; fallbackReason?: string }>('onboarding.planBlueprint', {
        prompt: input.prompt,
        preferredKind: input.preferredKind ?? 'auto',
        language: languageRef.current,
      });
    },
    [getActiveRpc],
  );

  const commitOnboardingBlueprint = useCallback(
    async (input: {
      blueprint: MobileOnboardingBlueprint;
      runInitialTask?: boolean;
    }): Promise<MobileOnboardingCommitResult | null> => {
      const rpc = getActiveRpc();
      if (!rpc) return null;
      const result = await rpc.invoke<MobileOnboardingCommitResult>('onboarding.commitBlueprint', {
        blueprint: input.blueprint,
        runInitialTask: input.runInitialTask === true,
      });
      await refreshWorkspace();
      return result;
    },
    [getActiveRpc, refreshWorkspace],
  );

  const startRemoteDeviceOAuth = useCallback(
    async (presetId: string): Promise<MobileDeviceOAuthStatus | null> => {
      const rpc = getActiveRpc();
      if (!rpc) return null;
      return rpc.invoke<MobileDeviceOAuthStatus>('models.startRemoteDeviceOAuth', { presetId });
    },
    [getActiveRpc],
  );

  const getRemoteOAuthStatus = useCallback(
    async (sessionId: string): Promise<MobileDeviceOAuthStatus | null> => {
      const rpc = getActiveRpc();
      if (!rpc) return null;
      return rpc.invoke<MobileDeviceOAuthStatus>('models.oauthStatus', { sessionId });
    },
    [getActiveRpc],
  );

  const cancelRemoteOAuth = useCallback(
    async (sessionId: string): Promise<void> => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      await rpc.invoke('models.cancelOAuth', { sessionId }).catch(() => {});
    },
    [getActiveRpc],
  );

  const commitRemoteOAuth = useCallback(
    async (sessionId: string, poolMode: 'pooled' | 'standalone' = 'pooled'): Promise<void> => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      await rpc.invoke('models.commitOAuthConnection', { sessionId, poolMode });
      await refreshWorkspace();
    },
    [getActiveRpc, refreshWorkspace],
  );

  const actionsValue = useMemo<RemoteAppActionsValue>(
    () => ({
      setLanguage,
      setRelayEnv,
      probeRelayEnv,
      setNonGmsKeepaliveMode,
      pairWithPayload,
      cancelPairing,
      switchHost,
      renameHost,
      removeHost,
      refreshWorkspace,
      loadBotConversation,
      createBotConversation,
      renameBotConversation,
      archiveBotConversation,
      setConversationPinned,
      markConversationRead,
      setConversationPlanMode,
      exportConversationMarkdown,
      deleteConversationPreview,
      deleteConversation,
      getMentionCatalog,
      searchBotConversations,
      sendBotMessage,
      retryBotMessage,
      editAndResendBotMessage,
      steerOrQueueBotMessage,
      updateQueuedMessage,
      reorderQueuedMessages,
      promoteQueuedToSteer,
      cancelRun,
      toggleSidebarPin,
      assignBotGroup,
      createBotGroup,
      renameBotGroup,
      reorderBotGroups,
      deleteBotGroup,
      assignFlowGroup,
      createFlowGroup,
      renameFlowGroup,
      reorderFlowGroups,
      deleteFlowGroup,
      setSidebarSortMode,
      reorderSidebarItems,
      loadGroupConversation,
      sendGroupMessage,
      cancelGroupRound,
      cancelGroupMemberRun,
      createGroupChat,
      createGroupChatFromBot,
      updateGroupChat,
      updateGroupChatMembers,
      archiveGroupChat,
      restoreGroupChat,
      createGroupSession,
      renameGroupSession,
      setGroupSessionPinned,
      markGroupSessionRead,
      archiveGroupSession,
      restoreGroupSession,
      deleteGroupSession,
      retryGroupMemberRun,
      getGroupRound,
      listModels,
      selectBotModel,
      listControlActions,
      undoControlAction,
      listBotMemory,
      listBotFollowUps,
      respondFollowUp,
      ignoreFollowUp,
      closeFollowUp,
      getConversationContext,
      compactConversation,
      forkConversation,
      listArchivedConversations,
      restoreConversation,
      previewRewind,
      commitRewind,
      inspectRunDetail,
      respondAttention,
      respondHostAttention,
      getAttentionFullPayload,
      submitA2uiAction,
      respondSwitchOffer,
      fetchUnifiedInbox,
      dismissInboxItems,
      undismissInboxItems,
      runInboxBatchAction,
      markAllInboxRead,
      undoInboxAction,
      listFlowRetrospective,
      triggerFlowRetrospective,
      applyFlowOptimization,
      rollbackFlowOptimization,
      dismissFlowOptimization,
      undoFlowOptimization,
      handoffFlowOptimizationToBot,
      rollbackFlowVersion,
      getFlow,
      getFlowDetail,
      getFlowVersion,
      attachFlowRun,
      reconcileTerminalRun,
      startFlow,
      rerunFlow,
      setFlowPaused,
      applyFlowOps,
      exportFlowFile,
      importFlowFile,
      handoffFlowToBot,
      toggleSchedule,
      runScheduleNow,
      triggerScheduleNow,
      listScheduleOccurrences,
      uploadAttachment,
      listWorkspaceFiles,
      readWorkspaceFile,
      listTurnChanges,
      getTurnChangeDetail,
      applyTurnChangeAction,
      listRunArtifacts,
      downloadArtifact,
      downloadAttachment,
      createBot,
      updateBot,
      uploadAvatar,
      archiveBot,
      restoreBot,
      deleteBot,
      listArchivedBots,
      listArchivedGroupChats,
      deleteGroupChat,
      getPushPreferences,
      setPushNotificationLevel,
      getQuietHours,
      setQuietHours,
      getSettingsOverview,
      getProactiveConfig,
      saveProactiveConfig,
      sendProactiveFeedbackAction,
      listBotWaits,
      closeBotWait,
      setBotNotificationLevel,
      listWebhooks,
      getWebhookRelayStatus,
      setWebhookEnabled,
      rotateWebhookUrl,
      listWebhookDeliveries,
      sendTestPush,
      listFlowTemplates,
      saveFlow,
      archiveFlow,
      restoreFlow,
      deleteFlow,
      previewSchedule,
      saveSchedule,
      deleteSchedule,
      saveBotMemory,
      deleteBotMemory,
      setBotMemoryTier,
      setBotMemoryPinned,
      setBotMemoryExpiry,
      restoreRetiredBotMemory,
      curateBotMemoryNow,
      previewUndoMemoryCuration,
      undoMemoryCurationBatch,
      listMemoryCandidates,
      applyMemoryCandidate,
      rejectMemoryCandidate,
      askSideQuestion,
      deleteConversationMessage,
      listBotTasks,
      cancelBotTask,
      searchGlobal,
      listLibrary,
      getLibraryItem,
      previewLibraryItem,
      stageLibraryItemToBot,
      getUsageSummary,
      getUsageBreakdown,
      getUsageQuotas,
      listMcpServers,
      listChannels,
      listMcpOptOuts,
      setMcpServerEnabled,
      bindMcpServerToBot,
      unbindMcpServerFromBot,
      listSkills,
      listSystemSkills,
      listSkillsForExecutor,
      inspectSkill,
      setSkillEnabled,
      bindSkillToBot,
      unbindSkillFromBot,
      listWorkspaceTree,
      fetchModelReadiness,
      fetchOnboardingTemplates,
      connectHostFreeOpenCode,
      openDesktopSettings,
      planOnboardingBlueprint,
      commitOnboardingBlueprint,
      startRemoteDeviceOAuth,
      getRemoteOAuthStatus,
      cancelRemoteOAuth,
      commitRemoteOAuth,
      clearLocalOfflineCache,
      disconnectAndReset,
    }),
    [
      setLanguage,
      setRelayEnv,
      probeRelayEnv,
      setNonGmsKeepaliveMode,
      pairWithPayload,
      cancelPairing,
      switchHost,
      renameHost,
      removeHost,
      refreshWorkspace,
      loadBotConversation,
      createBotConversation,
      renameBotConversation,
      archiveBotConversation,
      setConversationPinned,
      markConversationRead,
      setConversationPlanMode,
      exportConversationMarkdown,
      deleteConversationPreview,
      deleteConversation,
      getMentionCatalog,
      searchBotConversations,
      sendBotMessage,
      retryBotMessage,
      editAndResendBotMessage,
      steerOrQueueBotMessage,
      updateQueuedMessage,
      reorderQueuedMessages,
      promoteQueuedToSteer,
      cancelRun,
      toggleSidebarPin,
      assignBotGroup,
      createBotGroup,
      renameBotGroup,
      reorderBotGroups,
      deleteBotGroup,
      assignFlowGroup,
      createFlowGroup,
      renameFlowGroup,
      reorderFlowGroups,
      deleteFlowGroup,
      setSidebarSortMode,
      reorderSidebarItems,
      loadGroupConversation,
      sendGroupMessage,
      cancelGroupRound,
      cancelGroupMemberRun,
      createGroupChat,
      createGroupChatFromBot,
      updateGroupChat,
      updateGroupChatMembers,
      archiveGroupChat,
      restoreGroupChat,
      createGroupSession,
      renameGroupSession,
      setGroupSessionPinned,
      markGroupSessionRead,
      archiveGroupSession,
      restoreGroupSession,
      deleteGroupSession,
      retryGroupMemberRun,
      getGroupRound,
      listModels,
      selectBotModel,
      listControlActions,
      undoControlAction,
      listBotMemory,
      listBotFollowUps,
      respondFollowUp,
      ignoreFollowUp,
      closeFollowUp,
      getConversationContext,
      compactConversation,
      forkConversation,
      listArchivedConversations,
      restoreConversation,
      previewRewind,
      commitRewind,
      inspectRunDetail,
      respondAttention,
      respondHostAttention,
      getAttentionFullPayload,
      submitA2uiAction,
      respondSwitchOffer,
      fetchUnifiedInbox,
      dismissInboxItems,
      undismissInboxItems,
      runInboxBatchAction,
      markAllInboxRead,
      undoInboxAction,
      listFlowRetrospective,
      triggerFlowRetrospective,
      applyFlowOptimization,
      rollbackFlowOptimization,
      dismissFlowOptimization,
      undoFlowOptimization,
      handoffFlowOptimizationToBot,
      rollbackFlowVersion,
      getFlow,
      getFlowDetail,
      getFlowVersion,
      attachFlowRun,
      reconcileTerminalRun,
      startFlow,
      rerunFlow,
      setFlowPaused,
      applyFlowOps,
      exportFlowFile,
      importFlowFile,
      handoffFlowToBot,
      toggleSchedule,
      runScheduleNow,
      triggerScheduleNow,
      listScheduleOccurrences,
      uploadAttachment,
      listWorkspaceFiles,
      readWorkspaceFile,
      listTurnChanges,
      getTurnChangeDetail,
      applyTurnChangeAction,
      listRunArtifacts,
      downloadArtifact,
      downloadAttachment,
      createBot,
      updateBot,
      uploadAvatar,
      archiveBot,
      restoreBot,
      deleteBot,
      listArchivedBots,
      listArchivedGroupChats,
      deleteGroupChat,
      getPushPreferences,
      setPushNotificationLevel,
      getQuietHours,
      setQuietHours,
      getSettingsOverview,
      getProactiveConfig,
      saveProactiveConfig,
      sendProactiveFeedbackAction,
      listBotWaits,
      closeBotWait,
      setBotNotificationLevel,
      listWebhooks,
      getWebhookRelayStatus,
      setWebhookEnabled,
      rotateWebhookUrl,
      listWebhookDeliveries,
      sendTestPush,
      listFlowTemplates,
      saveFlow,
      archiveFlow,
      restoreFlow,
      deleteFlow,
      previewSchedule,
      saveSchedule,
      deleteSchedule,
      saveBotMemory,
      deleteBotMemory,
      setBotMemoryTier,
      setBotMemoryPinned,
      setBotMemoryExpiry,
      restoreRetiredBotMemory,
      curateBotMemoryNow,
      previewUndoMemoryCuration,
      undoMemoryCurationBatch,
      listMemoryCandidates,
      applyMemoryCandidate,
      rejectMemoryCandidate,
      askSideQuestion,
      deleteConversationMessage,
      listBotTasks,
      cancelBotTask,
      searchGlobal,
      listLibrary,
      getLibraryItem,
      previewLibraryItem,
      stageLibraryItemToBot,
      getUsageSummary,
      getUsageBreakdown,
      getUsageQuotas,
      listMcpServers,
      listChannels,
      listMcpOptOuts,
      setMcpServerEnabled,
      bindMcpServerToBot,
      unbindMcpServerFromBot,
      listSkills,
      listSystemSkills,
      listSkillsForExecutor,
      inspectSkill,
      setSkillEnabled,
      bindSkillToBot,
      unbindSkillFromBot,
      listWorkspaceTree,
      fetchModelReadiness,
      fetchOnboardingTemplates,
      connectHostFreeOpenCode,
      openDesktopSettings,
      planOnboardingBlueprint,
      commitOnboardingBlueprint,
      startRemoteDeviceOAuth,
      getRemoteOAuthStatus,
      cancelRemoteOAuth,
      commitRemoteOAuth,
      clearLocalOfflineCache,
      disconnectAndReset,
    ],
  );

  const value = useMemo<RemoteAppContextValue>(
    () => ({
      ...actionsValue,
      bootReady,
      language,
      testEntryEnabled,
      relayEnv,
      connectionState,
      pairingState,
      activeHost,
      hostPoolEntries,
      pushStatus,
      gmsAvailable,
      nonGmsKeepaliveMode,
      hostSummary,
      effectiveAcl,
      hostCapabilities,
      securityEvents,
      bots,
      botGroups,
      flowGroups,
      sidebarPrefs,
      groupChats,
      groupSessionsByChat,
      groupMessagesBySession,
      conversationsByBot,
      messagesBySession,
      hasMoreBySession,
      activeRuns,
      activeRunsBySession,
      activeRunsByGroupSession,
      activeRunByFlow,
      activeBotIds,
      queuedBySession,
      flows,
      schedules,
      attentions,
      allPendingAttentions,
      pendingAttentionCount,
    }),
    [
      actionsValue,
      bootReady,
      language,
      testEntryEnabled,
      relayEnv,
      connectionState,
      pairingState,
      activeHost,
      hostPoolEntries,
      pushStatus,
      gmsAvailable,
      nonGmsKeepaliveMode,
      hostSummary,
      effectiveAcl,
      hostCapabilities,
      securityEvents,
      bots,
      botGroups,
      flowGroups,
      sidebarPrefs,
      groupChats,
      groupSessionsByChat,
      groupMessagesBySession,
      conversationsByBot,
      messagesBySession,
      hasMoreBySession,
      activeRuns,
      activeRunsBySession,
      activeRunsByGroupSession,
      activeRunByFlow,
      activeBotIds,
      queuedBySession,
      flows,
      schedules,
      attentions,
      allPendingAttentions,
      pendingAttentionCount,
    ],
  );

  return (
    <RemoteActionsContext.Provider value={actionsValue}>
      <RemoteAppContext.Provider value={value}>{props.children}</RemoteAppContext.Provider>
    </RemoteActionsContext.Provider>
  );
}

export function useRemoteApp(): RemoteAppContextValue {
  const ctx = useContext(RemoteAppContext);
  if (!ctx) throw new Error('useRemoteApp must be called inside RemoteAppProvider');
  return ctx;
}

export function useRemoteActions(): RemoteAppActionsValue {
  const ctx = useContext(RemoteActionsContext);
  if (!ctx) throw new Error('useRemoteActions must be called inside RemoteAppProvider');
  return ctx;
}
