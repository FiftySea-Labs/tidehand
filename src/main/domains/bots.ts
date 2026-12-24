import { existsSync } from 'node:fs';
import { allocateAvatarPreset, resolveDefaultBotAvatar } from '@tidehand/avatar-kit';
import { DEFAULT_SESSION_TITLE, type SessionTitleSource } from '@tidehand/remote-protocol';
import { normalizeBrowserProfileBinding } from '../../shared/browser';
import {
  applyBotPreCreatedSessionPlaceholder,
  resolveBotSubmitTitleState,
  resolveExplicitCreateTitle,
  type SessionTitleService,
} from './session-title';
import { STORE_TABLES } from '../../shared/store-tables';
import {
  HostError,
  type AttachmentMeta,
  type Data,
  type Domains,
  type Handlers,
  type Item,
  type ModelSelection,
  type PreparedRun,
  type Run,
  type Runs,
  type Store,
} from '../../shared/host';
import { deleteSessionFileHistory } from './session-file-history';
import { migrateEntityAvatars } from './entity-avatars';
import type { Attachments } from './attachments';
import { revokeExecutorRulesOnTightening } from './approval-rules';
import { ensureDefaultBotWorkspace, isDefaultBotWorkspace, rollbackCreatedBotWorkspace } from './bot-workspace';
import { mirrorChannelScheduledPushRecord, type MirrorChannelScheduledPushParams } from './bot-channel-mirror';
import { setEphemeralRunClientContext } from './device-location-tool';
import { inspectBotConversationContext } from './bots/context-inspect';
import { createIdleSessionAutoArchiver } from './bots/session-auto-archive';
import * as messageLocation from './bots/message-location';
import { countUnreadForBotPrincipal, enrichBotsList, resolveCallerPrincipalId } from './entity-list-enrichment';
import {
  canCallerMutateBotMemory,
  getBotGrantMode,
  isOwnerPolicy,
  OWNER_PRINCIPAL_ID,
  resolveOriginPrincipalId,
  type RemoteAclStore,
} from '../remote/acl';
import * as projectRollover from './projects/rollover';
import {
  appendBotDelegationResultMessage,
  appendBotHandoffSystemMessage,
  formatConversationSendResponse,
} from './bots/session-system-messages';
import type { TurnChanges } from './turn-changes';
import { queryAllSessionMessages, querySessionMessagesPage } from '../storage/indexed-queries';
import {
  bool,
  digest,
  id,
  integer,
  MAX_CONVERSATION_MESSAGE_CHARS,
  optionalText,
  read,
  requestId,
  selection,
  terminal,
  text,
  version,
} from './common';
import { invalidateCompactions, type CompactionSummarizer } from './context';
import type { RunCapabilityProbes } from '../capabilities/evaluate-run';
import type { MemorySnapshot } from '../context/memory-helpers';
import { computeHarnessSessionKey } from '../context/session-keys';
import { createTurnContextSessionStore } from '../context/turn-context';
import { clearSessionHandoffApprovals } from '../models/dispatch-diagnostics';
import { removeSessionMemorySnapshots } from './memory-prompt';
import {
  isEligibleDirectReplyPayload,
  tryHandleDirectReplyInSend,
  tryResolvePendingAskUserByMessage,
} from './bots/ask-user-direct-reply';
import { createBotAutoCompactor } from './bots/auto-compaction';
import { appendSteeredBotMessage, startAndPersistBotSubmittedRun } from './bots/deferred-user-message';
import {
  applySessionMarkRead,
  applySessionMarkUnread,
  applySessionModelOverride,
  applySessionPinned,
  applySessionPlanMode,
  normalizeSessionModelOverride,
} from './bots/session-model-override';
import {
  deleteBotCascade,
  previewBotDeletion,
  purgeDeletedSessionStoreRows,
  redactDeletedSessionRuns,
} from './bots/bot-deletion';
import {
  assertPreparedBotSessionValid,
  commitBotConversationRewind,
  deleteBotConversationMessage,
  editAndResendBotConversation,
  ensureNoActiveRunForBotSession,
  exportBotConversationMarkdown,
  forkBotConversation,
  hasBlockingRunForBotSession,
  previewBotConversationDeletion,
  previewBotConversationRewind,
  resolveCallerOriginAndPolicy,
} from './bots/conversation-ops';
import { createBotRunLifecycle, resolveBotRunSessionId, type OnProactiveSettle } from './bots/run-lifecycle';
import { createScheduleDigestStore } from './bots/schedule-digests';
import { resolveLatestSettledSessionTokens, resolveSessionReportedContext } from './bots/session-context-usage';
import { listBotConversations } from './bots/list-sessions';
import {
  hydrateLegacyMessageTriggers,
  readBotSessionHistory,
  searchBotConversations,
  searchBotSessionHistory,
  searchBotSessionHistoryHybrid,
} from './bots/session-history';
import { deleteVectorEmbeddingsForSession } from '../storage/vector-store';
import type { SemanticIndexer } from './semantic-indexer';
import {
  normalizeAutoCompactThreshold,
  normalizeAvatarColor,
  normalizeBotAvatar,
  normalizeNotificationLevel,
  normalizePermissionPolicy,
  normalizeStarterPrompts,
  normalizeWorkspacePath,
  sanitizeContextRefsInput,
  type Bot,
  type ConversationRequest,
  type DelegationResultMeta,
  type Message,
  type ScheduleDigestRecord,
  type Session,
  type SessionSyncWatermark,
} from './bots/types';

export type { MemoryReadReceipt } from '@tidehand/remote-protocol';
export type { Bot, DelegationResultMeta, Message, ScheduleDigestRecord, Session, SessionSyncWatermark };

export function createBots(
  store: Store,
  runs: Runs,
  memory: (botId: string) => MemorySnapshot,
  invalidateSources: (botId: string, sourceIds: string[]) => void,
  attachments?: Attachments,
  extras?: {
    previewMemoryRemoval?: (botId: string, sourceIds: string[]) => { memoryIds: string[]; candidateIds: string[] };
    turnChanges?: TurnChanges;
    dataRoot?: string;
    aclStore?: RemoteAclStore;
    onScheduleChanged?: (scheduleId: string) => void;
    getCompactionSummarizer?: () => CompactionSummarizer | undefined;
    getUserProfile?: () => { version: number; displayName?: string; text: string };
    onTurnSettled?: (botId: string, sessionId: string, meta?: { isOwnerPrivateInteractive?: boolean }) => void;
    onPreCompaction?: (botId: string) => void;
    onSessionCompacted?: (botId: string, sessionId: string) => void;
    onSessionChanged?: (botId: string, sessionId: string) => void;
    onSessionBoundary?: (botId: string) => void;
    onProactiveSettle?: OnProactiveSettle;
    onBotDeleted?: (botId: string) => void;
    onSessionDeleted?: (sessionId: string) => void;
    getCapabilityProbes?: () => RunCapabilityProbes | undefined;
    getProjectRecentExternalEditsSince?: (projectId: string, sinceMs: number) => string[];
    getSessionTitleService?: () => SessionTitleService | undefined;
    semanticIndexer?: SemanticIndexer;
    maskText?: (text: string) => string;
    now?: () => number;
  },
) {
  migrateEntityAvatars(store, 'bot');
  const nowMs = extras?.now ?? Date.now;
  const scheduleDigests = createScheduleDigestStore(store, nowMs);
  const { listUnreadScheduleDigests } = scheduleDigests;
  const get = (botId: string) => read<Bot>(store, STORE_TABLES.bots, botId, 'BOT_NOT_FOUND');

  // DEC-01 Option A: smoothly migrate legacy non-archived BOTs using an isolated default sandbox directory
  // without an explicit `permissionPolicy` from `ask` -> `workspace_auto` (external dirs / family principals untouched).
  if (extras?.dataRoot) {
    const migrationFlag = store.get<Item>('host_migrations', 'bot-default-policy-v1');
    if (!migrationFlag) {
      store.transaction(() => {
        for (const bot of store.list<Bot>('bots')) {
          if (
            !bot.archived &&
            !bot.dedicatedPrincipalId &&
            bot.permissionPolicy === 'ask' &&
            bot.permissionPolicyExplicit !== true &&
            isDefaultBotWorkspace(extras.dataRoot!, bot.id, bot.workspacePath)
          ) {
            store.put<Bot>('bots', {
              ...bot,
              permissionPolicy: 'workspace_auto',
              version: bot.version + 1,
              updatedAt: Date.now(),
            });
          }
        }
        store.put('host_migrations', { id: 'bot-default-policy-v1', appliedAt: Date.now() });
      });
    }
  }

  function active(botId: string) {
    const bot = get(botId);
    if (bot.archived) throw new HostError('BOT_ARCHIVED', { id: botId });
    return bot;
  }

  function getSession(botId: string, sessionId: string, requireActive = false) {
    const session = store.get<Session>('bot_sessions', sessionId);
    if (!session || session.botId !== botId) throw new HostError('CONVERSATION_NOT_FOUND', { id: sessionId });
    if (requireActive && session.archived) throw new HostError('CONVERSATION_ARCHIVED', { id: sessionId });
    return session;
  }

  function sessionMessages(botId: string, sessionId: string) {
    return queryAllSessionMessages<Message>(store, botId, sessionId);
  }

  function createSession(
    botId: string,
    title: string,
    purpose: Session['purpose'] = 'chat',
    purposeRef?: string,
    ownership?: {
      ownerPrincipalId?: string;
      visibility?: 'private' | 'shared';
      modelOverride?: ModelSelection;
      projectId?: string;
      rolloverFromSessionId?: string;
      handoffSummary?: string;
      titleSource?: SessionTitleSource;
      titlePrefix?: string;
    },
  ) {
    const bot = active(botId);
    const now = nowMs();
    const ownerPrincipalId =
      typeof ownership?.ownerPrincipalId === 'string' && ownership.ownerPrincipalId.trim()
        ? ownership.ownerPrincipalId.trim()
        : OWNER_PRINCIPAL_ID;
    const visibility: 'private' | 'shared' = ownership?.visibility === 'shared' ? 'shared' : 'private';
    const normalizedOverride = normalizeSessionModelOverride(store, bot, ownership?.modelOverride);
    const created = store.put<Session>('bot_sessions', {
      id: id(),
      version: 1,
      botId,
      ...(ownership?.projectId ? { projectId: ownership.projectId } : {}),
      title,
      ...(ownership?.titleSource ? { titleSource: ownership.titleSource } : {}),
      ...(ownership?.titlePrefix ? { titlePrefix: ownership.titlePrefix } : {}),
      purpose,
      purposeRef,
      ownerPrincipalId,
      visibility,
      ...(ownership?.rolloverFromSessionId ? { rolloverFromSessionId: ownership.rolloverFromSessionId } : {}),
      ...(ownership?.handoffSummary ? { handoffSummary: ownership.handoffSummary } : {}),
      ...(normalizedOverride ? { modelOverride: normalizedOverride, modelOverrideUpdatedAt: now } : {}),
      archived: false,
      createdAt: now,
      updatedAt: now,
      nextSeq: 1,
      completedSeq: 0,
    });
    if (purpose === 'chat') {
      idleSessionArchiver.enforceSoftCap(botId, {
        projectId: ownership?.projectId,
        ownerPrincipalId,
        excludeSessionIds: new Set([created.id]),
      });
    }
    return created;
  }

  const LEGACY_SYSTEM_SESSION_TITLES = new Set(['Scheduled conversation', 'Flow conversation']);

  const ensureSession: Domains['ensureSession'] = (botId, purpose, purposeRef, customTitle, ownership) =>
    store.transaction(() => {
      active(botId);
      const title = customTitle?.trim().slice(0, 120);
      const existing = store
        .list<Session>('bot_sessions')
        .find((r) => r.botId === botId && r.purpose === purpose && r.purposeRef === purposeRef);
      if (!existing) {
        const cleanTitle = title || (purpose === 'schedule' ? 'Schedule run' : 'Delegation');
        return createSession(botId, cleanTitle, purpose, purposeRef, {
          ...ownership,
          titleSource: 'system_sync',
        }).id;
      }
      const loaded = getSession(botId, existing.id, true);
      if (title && LEGACY_SYSTEM_SESSION_TITLES.has(loaded.title) && loaded.title !== title) {
        store.put<Session>('bot_sessions', {
          ...loaded,
          title,
          titleSource: 'system_sync',
          version: loaded.version + 1,
          updatedAt: Date.now(),
        });
      }
      return loaded.id;
    });

  const createChatSession: NonNullable<Domains['createChatSession']> = (botId, customTitle, ownership) =>
    store.transaction(() => {
      active(botId);
      const trimmed = customTitle?.trim().slice(0, 120);
      const isDefault = !trimmed || trimmed === DEFAULT_SESSION_TITLE;
      return createSession(botId, isDefault ? DEFAULT_SESSION_TITLE : trimmed, 'chat', undefined, {
        ...ownership,
        titleSource: isDefault ? 'default' : 'system_sync',
      }).id;
    });

  function writeMessage(session: Session, role: Message['role'], body: string, fields: Partial<Message> = {}) {
    const completedSeq = fields.completedSeq ?? session.completedSeq;
    const ts = nowMs();
    store.put<Session>('bot_sessions', {
      ...session,
      nextSeq: session.nextSeq + 1,
      completedSeq,
      updatedAt: ts,
    });
    const saved = store.put<Message>('messages', {
      ...fields,
      id: fields.id ?? id(),
      botId: session.botId,
      sessionId: session.id,
      seq: session.nextSeq,
      role,
      text: body,
      createdAt: ts,
    });
    if (role !== 'system' && saved.kind !== 'compaction')
      extras?.semanticIndexer?.enqueueMessage(session.botId, saved.id);
    return saved;
  }

  const latestSessionReportedTokens = (botId: string, sessionId: string) =>
    resolveLatestSettledSessionTokens(store, botId, sessionId);
  const latestSessionReportedContext = (
    botId: string,
    sessionId: string,
    callerScope?: { restrictedNonOwner: boolean; principalId?: string },
  ) => resolveSessionReportedContext(store, runs, botId, sessionId, callerScope);

  function submit(input: Data, retry?: Run) {
    const botId = text(input.botId, 'botId', 200);
    const key = requestId(input);
    const rawAttachments = Array.isArray(input.attachmentIds)
      ? input.attachmentIds.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : (retry?.request.inputRefs ?? []);
    const sourceInput = retry?.request.input ?? input;
    const contextRefs = sanitizeContextRefsInput(sourceInput.contextRefs);
    const {
      origin: explicitOrigin,
      principalId: callerPrincipalId,
      policy: callerPolicy,
    } = resolveCallerOriginAndPolicy(input, extras?.aclStore);
    const clientContext = messageLocation.parseIncomingMobileClientContext(input, explicitOrigin, Boolean(retry));
    const attachedLocation = clientContext?.location;
    const cardAction = messageLocation.parseIncomingCardAction(input, retry?.request.input);
    const rawText = optionalText(sourceInput.text, 'text', MAX_CONVERSATION_MESSAGE_CHARS);
    const requestedSession = optionalText(input.sessionId, 'sessionId', 200);
    const replyToMessageId = optionalText(sourceInput.replyToMessageId, 'replyToMessageId', 200);
    const modelOverride = Object.hasOwn(input, 'modelOverride') ? selection(input.modelOverride) : undefined;
    const sessionModelOverride =
      !requestedSession && Object.hasOwn(input, 'sessionModelOverride')
        ? selection(input.sessionModelOverride)
        : undefined;
    const canCreateSharedSession =
      !callerPolicy || isOwnerPolicy(callerPolicy) || getBotGrantMode(callerPolicy, botId) === 'chat_shared';
    const requestedVisibility: 'private' | 'shared' =
      input.visibility === 'shared' && canCreateSharedSession ? 'shared' : 'private';
    const { messageText, headingLocation } = messageLocation.resolveSubmittedPayload({
      rawText,
      hasAttachments: rawAttachments.length > 0,
      hasContextRefs: contextRefs.length > 0,
      attachedLocation,
      isRetry: Boolean(retry),
      isNewSharedSession: !requestedSession && requestedVisibility === 'shared',
    });
    const fingerprint = messageLocation.buildConversationSendFingerprint({
      requestedSession,
      messageText,
      retryId: retry?.id,
      modelOverride,
      sessionModelOverride,
      rawAttachments,
      contextRefs,
      attachedLocation,
      cardAction,
      replyToMessageId,
    });

    let replayed = false;
    const committed = store.transaction(() => {
      const previous = store.get<ConversationRequest>('conversation_requests', botId + ':' + key);
      if (previous) {
        if (previous.fingerprint !== fingerprint) throw new HostError('REQUEST_CONFLICT');
        replayed = true;
        return formatConversationSendResponse(previous);
      }
      const activeBot = active(botId);
      const createScope = !requestedSession
        ? projectRollover.resolveBotSessionCreateScope(
            store,
            botId,
            optionalText(input.projectId, 'projectId', 200),
            requestedVisibility,
            callerPolicy,
          )
        : undefined;
      const headingText = messageLocation.resolveSessionHeadingSource(messageText, headingLocation);
      const titleState = resolveBotSubmitTitleState({
        store,
        explicitSessionTitle: optionalText(input.sessionTitle, 'sessionTitle', 120),
        headingText,
        rawAttachments,
        cardAction,
        headingLocation,
        contextRefs,
      });
      const nextSessionTitle = titleState.title;
      const explicitTitlePrefix = optionalText(input.titlePrefix, 'titlePrefix', 120);
      let session = requestedSession
        ? getSession(botId, requestedSession, true)
        : createSession(botId, nextSessionTitle, 'chat', undefined, {
            ownerPrincipalId: callerPrincipalId,
            visibility: createScope?.visibility ?? requestedVisibility,
            modelOverride: sessionModelOverride,
            titleSource: explicitTitlePrefix ? 'placeholder' : titleState.titleSource,
            ...(explicitTitlePrefix ? { titlePrefix: explicitTitlePrefix } : {}),
            ...(createScope?.projectId ? { projectId: createScope.projectId } : {}),
          });
      if (requestedSession && !retry) {
        session = applyBotPreCreatedSessionPlaceholder({
          titleService: extras?.getSessionTitleService?.(),
          session,
          headingText,
          attachmentNames: titleState.attachmentNames,
          cardAction,
          headingLocation,
          contextRefs,
        });
      }
      const oldMessageId = retry?.request.input?.messageId;
      const existingSessionMsgs = retry ? sessionMessages(botId, session.id) : [];
      const { effectiveClientContext, persistedLocation } = messageLocation.finalizeSessionMobileLocation({
        clientContext,
        session,
        rawText,
        hasAttachments: rawAttachments.length > 0,
        hasContextRefs: contextRefs.length > 0,
        retryMessageId: oldMessageId,
        retryDeferredInput: retry?.request.input,
        isRetry: Boolean(retry),
        existingMessages: () => existingSessionMsgs,
      });
      const directReplyResult = tryHandleDirectReplyInSend(store, {
        requestedSession,
        botId,
        sessionId: session.id,
        requestKey: key,
        fingerprint,
        rawText,
        messageText,
        hasAttachments: rawAttachments.length > 0,
        hasReplyToMessageId: Boolean(replyToMessageId),
        hasModelOverride: Boolean(modelOverride),
        hasCardAction: Boolean(cardAction),
        isRetry: Boolean(retry),
        contextRefs,
        attachedLocation: persistedLocation,
        callerPrincipalId,
        callerOrigin: explicitOrigin,
        makeMessageId: id,
        persistUserMessage: (messageId, runId, answeredAttentionId) =>
          writeMessage(session, 'user', messageText, {
            id: messageId,
            runId,
            answeredAttentionId,
            ...(persistedLocation ? { location: persistedLocation } : {}),
          }),
      });
      if (directReplyResult) return directReplyResult;

      const rollover = projectRollover.maybeAutoRolloverBotSession({
        store,
        bot: activeBot,
        session,
        input,
        retry,
        replyToMessageId,
        requestedSession,
        callerPrincipalId,
        callerPolicy,
        requestedVisibility,
        newSessionTitle: nextSessionTitle,
        nowMs: nowMs(),
        dataRoot: extras?.dataRoot,
        hasBlockingRun: hasBlockingRunForBotSession(store, botId, session.id),
        sessionMessages: () => sessionMessages(botId, session.id),
        latestReportedTokens: () => latestSessionReportedTokens(botId, session.id),
        createSession,
        appendHandoffMessage,
        reloadSession: (bid, sid) => getSession(bid, sid, true),
      });
      session = rollover.session;
      const { rolledOverFromSessionId, rolloverReason } = rollover;
      let effectiveReplyToMessageId = replyToMessageId;
      let replyPreview: string | undefined;
      if (effectiveReplyToMessageId) {
        const target = sessionMessages(botId, session.id).find((msg) => msg.id === effectiveReplyToMessageId);
        if (!target) {
          if (retry) effectiveReplyToMessageId = undefined;
          else throw new HostError('MESSAGE_NOT_FOUND');
        } else {
          replyPreview = messageLocation.buildMessageReplyPreview(target);
        }
      }
      const boundAttachments =
        rawAttachments.length && attachments ? attachments.bindToSession(botId, session.id, rawAttachments) : [];
      const messageId = typeof oldMessageId === 'string' ? oldMessageId : id();
      if (boundAttachments.length && attachments) {
        for (const att of boundAttachments) {
          attachments.updateMetadata(att.id, {
            messageId,
            origin: att.origin ?? 'upload',
          });
        }
      }
      const runOrigin: Data | undefined = retry
        ? {
            ...(explicitOrigin ?? {}),
            retryOf: retry.id,
            ...(modelOverride ? { switchOnce: true } : {}),
            ...(retry.request.origin?.onboardingTextOnly === true ? { onboardingTextOnly: true } : {}),
          }
        : explicitOrigin;
      const retriedMessageExists = Boolean(
        retry &&
          typeof oldMessageId === 'string' &&
          existingSessionMsgs.some((msg) => msg.id === oldMessageId && msg.role === 'user'),
      );
      const needsUserMessageWrite = !retry || !retriedMessageExists;
      const deferUserMessage = needsUserMessageWrite && hasBlockingRunForBotSession(store, botId, session.id);
      const voiceDictation =
        (retry ? retry.request.input?.voiceDictation : input.voiceDictation) === true ? true : undefined;
      const run = startAndPersistBotSubmittedRun({
        store,
        runsStart: (req) => runs.start(req as Parameters<typeof runs.start>[0]),
        session,
        botId,
        requestKey: key,
        writeMessage,
        existingSessionMsgs,
        needsUserMessageWrite,
        deferUserMessage,
        messageId,
        messageText,
        boundAttachments,
        contextRefs,
        persistedLocation,
        cardAction,
        replyToMessageId: effectiveReplyToMessageId,
        replyPreview,
        ...(voiceDictation ? { voiceDictation } : {}),
        modelOverride,
        runOrigin,
        retryRunId: retry?.id,
        onRunCreated: effectiveClientContext
          ? (runId) => setEphemeralRunClientContext(runId, effectiveClientContext)
          : undefined,
      });
      const result = formatConversationSendResponse({
        sessionId: session.id,
        messageId,
        runId: run.id,
        ...(deferUserMessage ? { queued: true } : {}),
        ...(rolledOverFromSessionId ? { rolledOverFromSessionId, rolloverReason } : {}),
      });
      store.put<ConversationRequest>('conversation_requests', { id: botId + ':' + key, fingerprint, ...result });
      return result;
    });
    if (!replayed) {
      extras?.onSessionChanged?.(botId, committed.sessionId);
    }
    return committed;
  }

  function submitChannelMessage(params: {
    botId: string;
    sessionKey: string;
    sessionTitle: string;
    sessionId?: string;
    silentByDefault?: boolean;
    requestId: string;
    text: string;
    attachmentIds?: string[];
    origin: Data;
  }) {
    const rawAttachments = Array.isArray(params.attachmentIds)
      ? params.attachmentIds.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : [];
    const rawText = optionalText(params.text, 'text', MAX_CONVERSATION_MESSAGE_CHARS);
    if (!rawText && !rawAttachments.length) throw new HostError('INVALID_FIELD', { field: 'text' });
    const messageText = rawText ?? 'Please inspect the attached files.';
    let replayed = false;
    const committed = store.transaction(() => {
      active(params.botId);
      const explicitSession = params.sessionId ? store.get<Session>('bot_sessions', params.sessionId) : undefined;
      const existing =
        explicitSession && explicitSession.botId === params.botId && !explicitSession.archived
          ? explicitSession
          : store
              .list<Session>('bot_sessions')
              .find(
                (row) =>
                  row.botId === params.botId &&
                  row.purpose === 'channel' &&
                  row.purposeRef === params.sessionKey &&
                  !row.archived,
              );
      const isThreadChannel = params.sessionKey.includes(':thread:');
      const session =
        existing ??
        createSession(params.botId, params.sessionTitle.slice(0, 120), 'channel', params.sessionKey, {
          titleSource: isThreadChannel ? 'placeholder' : 'system_sync',
        });
      const key = `${params.botId}:${params.requestId}`;
      const fingerprint = digest({ sessionId: session.id, messageText, rawAttachments });
      const previous = store.get<ConversationRequest>('conversation_requests', key);
      if (previous) {
        if (previous.fingerprint !== fingerprint) throw new HostError('REQUEST_CONFLICT');
        replayed = true;
        return {
          sessionId: previous.sessionId,
          messageId: previous.messageId,
          runId: previous.runId,
          ...(previous.queued ? { queued: true } : {}),
          ...(previous.resolvedAttentionId ? { resolvedAttentionId: previous.resolvedAttentionId } : {}),
          deduped: true,
        };
      }
      const isDirectChannelDm = params.origin?.chatType !== 'group';
      if (
        isDirectChannelDm &&
        existing &&
        isEligibleDirectReplyPayload({
          rawText,
          hasAttachments: rawAttachments.length > 0,
        })
      ) {
        const callerPrincipalId = resolveOriginPrincipalId(params.origin);
        const directMessageId = id();
        const resolved = tryResolvePendingAskUserByMessage(store, {
          botId: params.botId,
          sessionId: session.id,
          requestId: params.requestId,
          messageId: directMessageId,
          rawText: messageText,
          callerPrincipalId,
          callerOrigin: params.origin,
        });
        if (resolved) {
          writeMessage(session, 'user', messageText, {
            id: directMessageId,
            runId: resolved.sessionRunId,
            answeredAttentionId: resolved.attentionId,
          });
          const result = {
            sessionId: session.id,
            messageId: directMessageId,
            runId: resolved.sessionRunId,
            resolvedAttentionId: resolved.attentionId,
          };
          store.put<ConversationRequest>(STORE_TABLES.conversation_requests, { id: key, fingerprint, ...result });
          return { ...result, deduped: true };
        }
      }
      const boundAttachments =
        rawAttachments.length && attachments ? attachments.bindToSession(params.botId, session.id, rawAttachments) : [];
      const messageId = id();
      if (boundAttachments.length && attachments) {
        for (const att of boundAttachments) {
          attachments.updateMetadata(att.id, {
            messageId,
            origin: att.origin ?? 'upload',
          });
        }
      }
      const deferUserMessage = hasBlockingRunForBotSession(store, params.botId, session.id);
      const run = runs.start({
        requestId: 'channel:' + params.botId + ':' + params.requestId,
        trigger: 'bot_message',
        executor: { kind: 'bot', id: params.botId },
        target: { sessionId: session.id },
        input: {
          text: messageText,
          messageId,
          ...(deferUserMessage ? { deferredUserMessage: true } : {}),
          ...(params.silentByDefault === true ? { silentByDefault: true } : {}),
        },
        ...(boundAttachments.length ? { inputRefs: boundAttachments.map((item) => item.id) } : {}),
        origin: params.origin,
      });
      if (!deferUserMessage) {
        writeMessage(session, 'user', messageText, {
          id: messageId,
          runId: run.id,
          ...(boundAttachments.length ? { attachments: boundAttachments } : {}),
        });
      }
      const result = { sessionId: session.id, messageId, runId: run.id, ...(deferUserMessage ? { queued: true } : {}) };
      store.put<ConversationRequest>('conversation_requests', { id: key, fingerprint, ...result });
      return { ...result, deduped: false };
    });
    if (!replayed) {
      extras?.onSessionChanged?.(params.botId, committed.sessionId);
    }
    return committed;
  }

  function changeBot(input: Data, archived: boolean) {
    const updated = store.transaction(() => {
      const row = get(text(input.id ?? input.botId, 'botId', 200));
      version(row, input.expectedVersion);
      return store.put<Bot>('bots', { ...row, archived, version: row.version + 1, updatedAt: Date.now() });
    });
    if (archived) autoCompactor.forgetBot(updated.id);
    return updated;
  }

  function changeSession(input: Data, update: (row: Session) => Partial<Session>) {
    return store.transaction(() => {
      const row = getSession(text(input.botId, 'botId', 200), text(input.sessionId ?? input.id, 'sessionId', 200));
      version(row, input.expectedVersion);
      return store.put<Session>('bot_sessions', {
        ...row,
        ...update(row),
        version: row.version + 1,
        updatedAt: Date.now(),
      });
    });
  }

  function sourceIds(botId: string, sessionId: string) {
    return [sessionId, ...sessionMessages(botId, sessionId).map((message) => message.id)];
  }

  const ensureNoActiveRunForSession = (sessionId: string) => ensureNoActiveRunForBotSession(store, sessionId);

  const turnContextSessions = createTurnContextSessionStore({ store });
  const deletionDeps = {
    store,
    getBot: get,
    dataRoot: extras?.dataRoot,
    onBotDeleted: (id: string) => {
      autoCompactor.forgetBot(id);
      extras?.onBotDeleted?.(id);
    },
    onSessionDeleted: (sessionId: string) => {
      turnContextSessions.delete(sessionId);
      extras?.onSessionDeleted?.(sessionId);
    },
    onScheduleChanged: extras?.onScheduleChanged,
  };
  const resetSessionRuntimeState = (botId: string, sessionId: string) => {
    turnContextSessions.reset(sessionId);
    autoCompactor.resetSessionFailures(sessionId, { removeWorkspaceDocSnapshots: true });
    removeSessionMemorySnapshots(store, sessionId);
    const canonicalKey = computeHarnessSessionKey(botId, sessionId);
    store.remove(STORE_TABLES.harness_sessions, canonicalKey);
    store.remove(STORE_TABLES.harness_sessions, sessionId);
    clearSessionHandoffApprovals(canonicalKey);
  };
  const idleSessionArchiver = createIdleSessionAutoArchiver({
    store,
    now: nowMs,
    onArchived: (session) => {
      autoCompactor.resetSessionFailures(session.id);
      extras?.onSessionChanged?.(session.botId, session.id);
    },
  });
  const conversationOpsDeps = {
    store,
    runs,
    getBot: get,
    getActiveBot: active,
    getSession,
    sessionMessages,
    ensureNoActiveRunForSession,
    invalidateSources,
    previewMemoryRemoval: extras?.previewMemoryRemoval,
    attachments,
    turnChanges: extras?.turnChanges,
    aclStore: extras?.aclStore,
    getUserProfile: extras?.getUserProfile,
    onSessionReset: (sessionId: string, botId?: string) => {
      const resolvedBotId = botId ?? store.get<Session>('bot_sessions', sessionId)?.botId;
      if (resolvedBotId) {
        resetSessionRuntimeState(resolvedBotId, sessionId);
      } else {
        turnContextSessions.reset(sessionId);
        autoCompactor.resetSessionFailures(sessionId, { removeWorkspaceDocSnapshots: true });
        removeSessionMemorySnapshots(store, sessionId);
      }
    },
    onSessionChanged: extras?.onSessionChanged,
    onEnforceSoftCap: idleSessionArchiver.enforceSoftCap,
    semanticIndexer: extras?.semanticIndexer,
    maskText: extras?.maskText,
    now: nowMs,
  };

  const handlers = {
    'bots.list': (input) =>
      enrichBotsList(
        store,
        store
          .list<Bot>('bots')
          .filter((row) => input.includeArchived === true || !row.archived)
          .sort((a, b) => b.updatedAt - a.updatedAt),
        resolveCallerPrincipalId(input),
      ),
    'bots.get': (input) => {
      const bot = get(text(input.id ?? input.botId, 'botId', 200));
      return { ...bot, unreadCount: countUnreadForBotPrincipal(store, bot.id, resolveCallerPrincipalId(input)) };
    },
    'bots.save': (input) => {
      let createdDefaultDir: string | undefined;
      let upgradedToTrustedBotId: string | undefined;
      let prevBotSnapshot: Bot | undefined;
      try {
        const saved = store.transaction(() => {
          const botId = optionalText(input.id ?? input.botId, 'botId', 200);
          const previous = botId ? get(botId) : undefined;
          if (previous) version(previous, input.expectedVersion);
          const nextId = previous?.id ?? id();
          const now = Date.now();
          const summary = Object.hasOwn(input, 'summary')
            ? optionalText(input.summary, 'summary', 240)
            : previous?.summary;
          const selected = normalizeBotAvatar(input.avatar);
          const avatar =
            selected ??
            (previous
              ? input.avatar === null
                ? resolveDefaultBotAvatar(nextId)
                : (previous.avatar ?? resolveDefaultBotAvatar(nextId))
              : allocateAvatarPreset('bot', store.list<Bot>(STORE_TABLES.bots)));
          // Legacy color-only clients may still write this compatibility field.
          const explicitColor = normalizeAvatarColor(input.avatarColor);
          const avatarColor =
            selected || input.avatar === null ? avatar.tone : (explicitColor ?? previous?.avatarColor ?? avatar.tone);
          let workspacePath = Object.hasOwn(input, 'workspacePath')
            ? normalizeWorkspacePath(input.workspacePath, { dataRoot: extras?.dataRoot, botId: nextId })
            : previous?.workspacePath;
          // Auto-provision `<dataRoot>/bots/<botId>` for newly created BOTs when no explicit workspace is given.
          if (!previous && !workspacePath && extras?.dataRoot) {
            const provisioned = ensureDefaultBotWorkspace(extras.dataRoot, nextId);
            workspacePath = provisioned.path;
            if (provisioned.created) createdDefaultDir = provisioned.path;
          }
          const explicitPolicy =
            Object.hasOwn(input, 'permissionPolicy') &&
            input.permissionPolicy !== undefined &&
            input.permissionPolicy !== '';
          const permissionPolicy = explicitPolicy
            ? normalizePermissionPolicy(input.permissionPolicy)
            : (previous?.permissionPolicy ?? 'workspace_auto');
          const permissionPolicyExplicit = explicitPolicy || previous?.permissionPolicyExplicit === true;
          const allowWebSearch = Object.hasOwn(input, 'allowWebSearch')
            ? input.allowWebSearch === true
            : (previous?.allowWebSearch ?? false);
          const allowShell = Object.hasOwn(input, 'allowShell')
            ? input.allowShell !== false
            : (previous?.allowShell ?? true);
          const browserProfile = Object.hasOwn(input, 'browserProfile')
            ? input.browserProfile === null || input.browserProfile === undefined
              ? undefined
              : normalizeBrowserProfileBinding(input.browserProfile)
            : previous?.browserProfile;
          const autoCompactThreshold = Object.hasOwn(input, 'autoCompactThreshold')
            ? normalizeAutoCompactThreshold(input.autoCompactThreshold)
            : previous?.autoCompactThreshold;
          const allowExtendedContextWindow = Object.hasOwn(input, 'allowExtendedContextWindow')
            ? input.allowExtendedContextWindow === true
            : (previous?.allowExtendedContextWindow ?? false);
          const starterPrompts = Object.hasOwn(input, 'starterPrompts')
            ? normalizeStarterPrompts(input.starterPrompts)
            : previous?.starterPrompts;
          const dedicatedPrincipalId = Object.hasOwn(input, 'dedicatedPrincipalId')
            ? optionalText(input.dedicatedPrincipalId, 'dedicatedPrincipalId', 128)
            : previous?.dedicatedPrincipalId;
          const groupId = Object.hasOwn(input, 'groupId')
            ? optionalText(input.groupId, 'groupId', 200)
            : previous?.groupId;
          prevBotSnapshot = previous;
          if (previous && previous.permissionPolicy !== 'trusted' && permissionPolicy === 'trusted') {
            upgradedToTrustedBotId = nextId;
          }
          return store.put<Bot>('bots', {
            id: nextId,
            version: (previous?.version ?? 0) + 1,
            name: text(input.name, 'name', 120),
            role: text(input.role ?? input.instructions, 'role'),
            ...(summary !== undefined ? { summary } : {}),
            avatarColor,
            avatar,
            ...(workspacePath !== undefined ? { workspacePath } : {}),
            permissionPolicy,
            ...(permissionPolicyExplicit ? { permissionPolicyExplicit: true } : {}),
            ...(allowWebSearch ? { allowWebSearch: true } : {}),
            allowShell,
            ...(browserProfile !== undefined ? { browserProfile } : {}),
            ...(autoCompactThreshold !== undefined ? { autoCompactThreshold } : {}),
            ...(allowExtendedContextWindow ? { allowExtendedContextWindow: true } : {}),
            ...(starterPrompts !== undefined ? { starterPrompts } : {}),
            ...(dedicatedPrincipalId !== undefined ? { dedicatedPrincipalId } : {}),
            ...(groupId !== undefined ? { groupId } : {}),
            selection: Object.hasOwn(input, 'selection') ? selection(input.selection) : previous?.selection,
            archived: previous?.archived ?? false,
            historyEpoch: previous?.historyEpoch ?? 0,
            createdAt: previous?.createdAt ?? now,
            updatedAt: now,
          });
        });
        revokeExecutorRulesOnTightening(store, { kind: 'bot', id: saved.id }, prevBotSnapshot, saved);
        if (
          prevBotSnapshot &&
          JSON.stringify(prevBotSnapshot.selection ?? null) !== JSON.stringify(saved.selection ?? null)
        ) {
          autoCompactor.invalidateBotWarmPrefixes(saved.id);
        }
        if (upgradedToTrustedBotId) {
          runs.settleBotApprovalsOnTrustedUpgrade?.(upgradedToTrustedBotId);
        }
        return saved;
      } catch (error) {
        if (createdDefaultDir) rollbackCreatedBotWorkspace(createdDefaultDir);
        throw error;
      }
    },
    'bots.setAllowWebSearch': (input) =>
      store.transaction(() => {
        const bot = active(text(input.id ?? input.botId, 'botId', 200));
        if (input.expectedVersion !== undefined) version(bot, input.expectedVersion);
        const allowWebSearch = input.allowWebSearch === true;
        const next: Bot = { ...bot, version: bot.version + 1, updatedAt: Date.now() };
        if (allowWebSearch) next.allowWebSearch = true;
        else delete next.allowWebSearch;
        return store.put<Bot>('bots', next);
      }),
    'bots.setAllowShell': (input) =>
      store.transaction(() => {
        const bot = active(text(input.id ?? input.botId, 'botId', 200));
        if (input.expectedVersion !== undefined) version(bot, input.expectedVersion);
        const allowShell = bool(input.allowShell, 'allowShell');
        const saved = store.put<Bot>('bots', { ...bot, allowShell, version: bot.version + 1, updatedAt: Date.now() });
        revokeExecutorRulesOnTightening(store, { kind: 'bot', id: saved.id }, bot, saved);
        return saved;
      }),
    'bots.setNotificationLevel': (input) =>
      store.transaction(() => {
        const bot = active(text(input.id ?? input.botId, 'botId', 200));
        if (input.expectedVersion !== undefined) version(bot, input.expectedVersion);
        const notificationLevel = normalizeNotificationLevel(input.level ?? input.notificationLevel);
        const next: Bot = { ...bot, version: bot.version + 1, updatedAt: Date.now() };
        if (notificationLevel) next.notificationLevel = notificationLevel;
        else delete next.notificationLevel;
        return store.put<Bot>('bots', next);
      }),
    'bots.ensureDefaultWorkspace': (input) => {
      if (!extras?.dataRoot) throw new HostError('STORAGE_UNAVAILABLE');
      const dataRoot = extras.dataRoot;
      let createdDefaultDir: string | undefined;
      try {
        return store.transaction(() => {
          const bot = active(text(input.id ?? input.botId, 'botId', 200));
          if (input.expectedVersion !== undefined) version(bot, input.expectedVersion);
          const needsProvision = input.resetToDefault === true || !bot.workspacePath || !existsSync(bot.workspacePath);
          if (!needsProvision) return bot;
          const provisioned = ensureDefaultBotWorkspace(dataRoot, bot.id);
          if (provisioned.created) createdDefaultDir = provisioned.path;
          if (bot.workspacePath === provisioned.path) return bot;
          const saved = store.put<Bot>('bots', {
            ...bot,
            workspacePath: provisioned.path,
            version: bot.version + 1,
            updatedAt: Date.now(),
          });
          revokeExecutorRulesOnTightening(store, { kind: 'bot', id: saved.id }, bot, saved);
          return saved;
        });
      } catch (error) {
        if (createdDefaultDir) rollbackCreatedBotWorkspace(createdDefaultDir);
        throw error;
      }
    },
    'bots.archive': (input) => changeBot(input, true),
    'bots.restore': (input) => changeBot(input, false),
    'bots.deletePreview': (input) => previewBotDeletion(deletionDeps, input),
    'bots.delete': (input) => deleteBotCascade(deletionDeps, input),
    'conversations.list': (input) =>
      listBotConversations(
        { store, assertBotExists: get, getSessionTitleService: extras?.getSessionTitleService },
        input,
      ),
    'conversations.page': (input) => {
      const botId = text(input.botId, 'botId', 200);
      const sessionId = text(input.sessionId, 'sessionId', 200);
      const session = getSession(botId, sessionId);
      const limit = input.limit === undefined ? 50 : integer(input.limit, 'limit', 1, 200);
      const beforeSeq =
        input.beforeSeq === undefined ? Infinity : integer(input.beforeSeq, 'beforeSeq', 1, Number.MAX_SAFE_INTEGER);
      const page = querySessionMessagesPage<Message>(store, botId, sessionId, beforeSeq, limit);
      const hydrated = hydrateLegacyMessageTriggers(store, page.items);
      return { ...page, items: messageLocation.stripSharedSessionLocations(session, hydrated) };
    },
    'conversations.create': (input) => {
      const botId = text(input.botId, 'botId', 200);
      const { principalId: ownerPrincipalId, policy: callerPolicy } = resolveCallerOriginAndPolicy(
        input,
        extras?.aclStore,
      );
      const scope = projectRollover.resolveBotSessionCreateScope(
        store,
        botId,
        optionalText(input.projectId, 'projectId', 200),
        input.visibility,
        callerPolicy,
      );
      const { title, titleSource } = resolveExplicitCreateTitle(input);
      return createSession(botId, title, 'chat', undefined, {
        ownerPrincipalId,
        ...scope,
        titleSource,
        ...(Object.hasOwn(input, 'modelOverride') ? { modelOverride: selection(input.modelOverride) } : {}),
      });
    },
    'conversations.rename': (input) => {
      const updated = changeSession(input, () => ({
        title: text(input.title, 'title', 120),
        titleSource: 'user' as SessionTitleSource,
      }));
      extras?.getSessionTitleService?.()?.cancel(updated.id);
      return updated;
    },
    'conversations.regenerateTitle': (input) => {
      const titleSvc = extras?.getSessionTitleService?.();
      if (!titleSvc) throw new HostError('SESSION_TITLE_UNAVAILABLE');
      return titleSvc.regenerateBotSessionTitle(
        text(input.botId, 'botId', 200),
        text(input.sessionId, 'sessionId', 200),
      );
    },
    'conversations.setPinned': (input) => applySessionPinned({ store, getSession, now: nowMs }, input),
    'conversations.markRead': (input) => applySessionMarkRead({ store, getSession }, input),
    'conversations.markUnread': (input) => applySessionMarkUnread({ store, getSession }, input),
    'conversations.archive': (input) => {
      const updated = changeSession(input, () => ({ archived: true, pinned: false }));
      autoCompactor.resetSessionFailures(updated.id);
      return updated;
    },
    'conversations.restore': (input) => {
      const restored = changeSession(input, (row) => {
        active(row.botId);
        return { archived: false, autoArchivedAt: undefined, autoArchiveReason: undefined };
      });
      if (restored.purpose === 'chat') {
        idleSessionArchiver.enforceSoftCap(restored.botId, {
          projectId: restored.projectId,
          ownerPrincipalId: restored.ownerPrincipalId,
          excludeSessionIds: new Set([restored.id]),
        });
      }
      return restored;
    },
    'conversations.setFocused': (input) => idleSessionArchiver.handleSetFocusedInput(input),
    'conversations.search': (input) => {
      const botId = text(input.botId, 'botId', 200);
      const query = text(input.query, 'query', 200);
      get(botId);
      return searchBotConversations(store, botId, query, {
        includeArchived: input.includeArchived === true,
        activeProjectId: optionalText(input.activeProjectId, 'activeProjectId', 200),
        sanitizeMessage: (session, message) => messageLocation.stripSharedSessionLocation(session, message),
      });
    },
    'conversations.deletePreview': (input) => previewBotConversationDeletion(conversationOpsDeps, input),
    'conversations.delete': (input) => {
      const botId = text(input.botId, 'botId', 200);
      const sessionId = text(input.sessionId, 'sessionId', 200);
      const harnessKey = store.transaction(() => {
        const row = getSession(botId, sessionId);
        version(row, input.expectedVersion);
        if (input.confirmed !== true) throw new HostError('CONFIRM_REQUIRED');
        const relatedRuns = store.list<Run>('runs').filter((run) => run.request.target.sessionId === row.id);
        if (relatedRuns.some((run) => !terminal.has(run.status))) throw new HostError('CONVERSATION_BUSY');
        const ids = sourceIds(botId, row.id);
        const { policy: delPolicy } = resolveCallerOriginAndPolicy(input, extras?.aclStore);
        if (canCallerMutateBotMemory(delPolicy, botId)) invalidateSources(botId, ids);
        invalidateCompactions(store, botId, ids);
        attachments?.removeSessionAttachments(botId, row.id);
        extras?.turnChanges?.removeForSession(botId, row.id);
        for (const message of sessionMessages(botId, row.id)) store.remove('messages', message.id);
        deleteVectorEmbeddingsForSession(store, row.id);
        redactDeletedSessionRuns(store, relatedRuns);
        for (const item of store.list('schedule_open_items')) {
          if (item.sessionId === row.id || item.id.startsWith(row.id + ':'))
            store.remove('schedule_open_items', item.id);
        }
        removeSessionMemorySnapshots(store, row.id);
        deleteSessionFileHistory(store, row.id);
        store.remove('bot_sessions', row.id);
        turnContextSessions.delete(row.id);
        extras?.getSessionTitleService?.()?.cancel(row.id);
        extras?.onSessionDeleted?.(row.id);
        autoCompactor.resetSessionFailures(row.id, { removeWorkspaceDocSnapshots: true });
        return purgeDeletedSessionStoreRows(store, botId, row.id);
      });
      clearSessionHandoffApprovals(harnessKey);
      return { sessionId };
    },
    'conversations.setPlanMode': (input) =>
      applySessionPlanMode({ store, getActiveBot: active, getSession, now: nowMs }, input),
    'conversations.setModelOverride': (input) =>
      applySessionModelOverride(
        {
          store,
          getActiveBot: active,
          getSession,
          invalidateSessionWarmPrefix: (sid) => autoCompactor.invalidateSessionWarmPrefix(sid),
          onSessionChanged: extras?.onSessionChanged,
          now: nowMs,
        },
        input,
      ),
    'conversations.deleteMessage': (input) => deleteBotConversationMessage(conversationOpsDeps, input),
    'conversations.editAndResend': (input) => editAndResendBotConversation(conversationOpsDeps, input),
    'conversations.context': (input) =>
      inspectBotConversationContext({
        store,
        input,
        aclStore: extras?.aclStore,
        getBot: get,
        getSession,
        sessionMessages,
        memory,
        latestSessionReportedContext,
        hasPreparedPreCompaction: (b, s) => autoCompactor.hasPreparedPreCompaction(b, s),
      }),
    'conversations.compact': async (input) => {
      const botId = text(input.botId, 'botId', 200);
      const sessionId = text(input.sessionId, 'sessionId', 200);
      const instructions = optionalText(input.instructions, 'instructions', 500);
      return autoCompactor.runManualCompact({
        botId,
        sessionId,
        instructions,
        getActiveBot: active,
        getActiveSession: (targetBotId, targetSessionId) => getSession(targetBotId, targetSessionId, true),
        ensureNoActiveRun: () => ensureNoActiveRunForSession(sessionId),
      });
    },
    'conversations.fork': (input) => forkBotConversation(conversationOpsDeps, input),
    'conversations.exportMarkdown': (input) => exportBotConversationMarkdown(conversationOpsDeps, input),
    'conversations.send': (input) => submit(input),
    'conversations.rewindPreview': (input) => previewBotConversationRewind(conversationOpsDeps, input),
    'conversations.rewindCommit': (input) => commitBotConversationRewind(conversationOpsDeps, input),
    'conversations.retry': (input) => {
      const original = runs.get(text(input.runId, 'runId', 200));
      if (
        original?.request.trigger !== 'bot_message' ||
        original.request.origin?.delegationWakeup === true ||
        !terminal.has(original.status) ||
        !original.request.target.sessionId
      )
        throw new HostError('RUN_NOT_RETRYABLE');
      if (original.needsVerification && Object.hasOwn(input, 'modelOverride'))
        throw new HostError('RUN_NEEDS_VERIFICATION');
      if (input.botId !== original.request.executor.id) throw new HostError('BOT_NOT_FOUND');
      return submit({ ...input, sessionId: original.request.target.sessionId }, original);
    },
  } satisfies Handlers;

  const autoCompactor = createBotAutoCompactor({
    store,
    memory,
    sessionMessages,
    latestSessionReportedTokens,
    writeMessage,
    onPreCompaction: extras?.onPreCompaction,
    onCompacted: (sessionId) => turnContextSessions.reset(sessionId),
    onSessionCompacted: extras?.onSessionCompacted,
    getCompactionSummarizer: extras?.getCompactionSummarizer,
  });

  const { prepare, settle } = createBotRunLifecycle({
    store,
    memory,
    attachments,
    getActiveBot: active,
    getSession,
    sessionMessages,
    writeMessage,
    autoCompactor,
    scheduleDigests,
    ...extras,
    turnContextSessions,
  });

  function validatePrepared(run: Run, prepared: PreparedRun) {
    const bot = active(run.request.executor.id);
    const sessionId = text(resolveBotRunSessionId(run), 'sessionId', 200);
    assertPreparedBotSessionValid(store, bot, getSession(bot.id, sessionId, true), prepared);
  }

  function validateActiveSecurity(run: Run) {
    const bot = active(run.request.executor.id);
    const sessionId = resolveBotRunSessionId(run);
    if (sessionId) {
      getSession(bot.id, sessionId, true);
    }
  }

  const historyDeps = { store, assertBotExists: get, sessionMessages };

  function searchSessionHistory(botId: string, query: string, options?: Parameters<typeof searchBotSessionHistory>[3]) {
    return searchBotSessionHistory(historyDeps, botId, query, options);
  }
  function searchSessionHistoryHybrid(
    botId: string,
    query: string,
    options?: Parameters<typeof searchBotSessionHistory>[3],
  ) {
    return searchBotSessionHistoryHybrid(historyDeps, botId, query, {
      ...options,
      semanticIndexer: extras?.semanticIndexer,
    });
  }

  function readSessionHistory(botId: string, sessionId: string, options?: Parameters<typeof readBotSessionHistory>[3]) {
    return readBotSessionHistory(historyDeps, botId, sessionId, options);
  }

  /**
   * Appends a visible steered user message to an active session without creating a duplicate Run.
   */
  function appendSteeredMessage(
    botId: string,
    sessionId: string,
    runId: string,
    body: string,
    attachmentIds?: string[],
    messageId?: string,
    meta?: { replyToMessageId?: string; replyPreview?: string; location?: unknown },
  ) {
    const bind = attachments
      ? (b: string, s: string, ids: string[]) => attachments.bindToSession(b, s, ids)
      : undefined;
    const deps = {
      store,
      active,
      getSession,
      writeMessage,
      bindAttachments: bind,
      onSessionChanged: extras?.onSessionChanged,
    };
    return appendSteeredBotMessage(deps, botId, sessionId, runId, body, attachmentIds, messageId, meta);
  }

  const systemMsgDeps = { store, active, getSession, sessionMessages, writeMessage };
  const appendDelegationResult = (
    botId: string,
    sessionId: string,
    payload: DelegationResultMeta,
    resultAttachments?: AttachmentMeta[],
  ) => appendBotDelegationResultMessage(systemMsgDeps, botId, sessionId, payload, resultAttachments);

  const appendHandoffMessage = (botId: string, sessionId: string, summary: string) =>
    appendBotHandoffSystemMessage(systemMsgDeps, botId, sessionId, summary);

  function mirrorChannelScheduledPush(params: MirrorChannelScheduledPushParams): string | undefined {
    return mirrorChannelScheduledPushRecord({ store, createSession, writeMessage }, params);
  }

  return {
    handlers,
    get,
    active,
    getSession,
    ensureSession,
    createChatSession,
    submit,
    submitChannelMessage,
    mirrorChannelScheduledPush,
    prepare,
    validatePrepared,
    validateActiveSecurity,
    settle,
    sessionMessages,
    searchSessionHistory,
    searchSessionHistoryHybrid,
    readSessionHistory,
    appendSteeredMessage,
    appendDelegationResult,
    appendHandoffMessage,
    listUnreadScheduleDigests,
    recordWarmPrefixSnapshot: autoCompactor.recordWarmPrefixSnapshot,
    startIdleSessionSweep: () => idleSessionArchiver.start(),
    sweepIdleSessionsNow: () => idleSessionArchiver.sweepNow(),
    onBackgroundPreCompactionSettingChanged: (enabled: boolean) =>
      autoCompactor.onBackgroundPreCompactionSettingChanged(enabled),
    close: () => {
      idleSessionArchiver.stop();
      autoCompactor.dispose();
    },
  };
}

export type Bots = ReturnType<typeof createBots>;
