import { existsSync } from 'node:fs';
import { allocateAvatarPreset, resolveDefaultBotAvatar } from '@tidehand/avatar-kit';
import { normalizeBrowserProfileBinding } from '../../shared/browser';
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
import { migrateEntityAvatars } from './entity-avatars';
import type { Attachments } from './attachments';
import { revokeExecutorRulesOnTightening } from './approval-rules';
import { ensureDefaultBotWorkspace, isDefaultBotWorkspace, rollbackCreatedBotWorkspace } from './bot-workspace';
import { mirrorChannelScheduledPushRecord, type MirrorChannelScheduledPushParams } from './bot-channel-mirror';
import { setEphemeralRunClientContext } from './device-location-tool';
import * as messageLocation from './bots/message-location';
import {
  countUnreadForBotPrincipal,
  enrichBotsList,
  resolveCallerPrincipalId,
  resolveSessionReadCursor,
} from './entity-list-enrichment';
import {
  canAccessBotMemory,
  canCallerMutateBotMemory,
  getBotGrantMode,
  isOwnerPolicy,
  OWNER_PRINCIPAL_ID,
  resolveOriginPrincipalId,
  type PrincipalAclPolicy,
  type RemoteAclStore,
} from '../remote/acl';
import type { TurnChanges } from './turn-changes';
import {
  queryAllSessionMessages,
  queryBotSessions,
  queryPendingAttentionRecords,
  queryRunsForBot,
  querySessionMessagesPage,
} from '../storage/indexed-queries';
import {
  bool,
  digest,
  heading,
  id,
  integer,
  lookupText,
  MAX_CONVERSATION_MESSAGE_CHARS,
  optionalText,
  read,
  requestId,
  selection,
  terminal,
  text,
  version,
} from './common';
import { inspectSessionContext, invalidateCompactions, type CompactionSummarizer } from './context';
import { resolveConversationRuntimeState, type ConversationRuntimeSummary } from '@tidehand/composer-kit';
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
import {
  applySessionMarkRead,
  applySessionMarkUnread,
  applySessionModelOverride,
  applySessionPinned,
  applySessionPlanMode,
  normalizeSessionModelOverride,
} from './bots/session-model-override';
import { deleteBotCascade, previewBotDeletion, purgeDeletedSessionStoreRows } from './bots/bot-deletion';
import {
  assertPreparedBotSessionValid,
  bumpSessionHistoryEpoch,
  commitBotConversationRewind,
  editAndResendBotConversation,
  ensureNoActiveRunForBotSession,
  exportBotConversationMarkdown,
  forkBotConversation,
  previewBotConversationDeletion,
  previewBotConversationRewind,
  resolveCallerOriginAndPolicy,
} from './bots/conversation-ops';
import {
  createBotRunLifecycle,
  isInternalProactiveReflectionRun,
  resolveBotRunSessionId,
  type OnProactiveSettle,
} from './bots/run-lifecycle';
import { createScheduleDigestStore } from './bots/schedule-digests';
import { resolveLatestSettledSessionTokens, resolveSessionReportedContext } from './bots/session-context-usage';
import { formatDelegationSystemErrorSummary } from './delegation-error-format';
import { hydrateLegacyMessageTriggers, readBotSessionHistory, searchBotSessionHistory } from './bots/session-history';
import {
  normalizeAutoCompactThreshold,
  normalizeAvatarColor,
  normalizeBotAvatar,
  normalizeNotificationLevel,
  normalizePermissionPolicy,
  normalizeStarterPrompts,
  normalizeWorkspacePath,
  redactSecretTokens,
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
    getCapabilityProbes?: () => RunCapabilityProbes | undefined;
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
    ownership?: { ownerPrincipalId?: string; visibility?: 'private' | 'shared'; modelOverride?: ModelSelection },
  ) {
    const bot = active(botId);
    const now = Date.now();
    const ownerPrincipalId =
      typeof ownership?.ownerPrincipalId === 'string' && ownership.ownerPrincipalId.trim()
        ? ownership.ownerPrincipalId.trim()
        : OWNER_PRINCIPAL_ID;
    const visibility: 'private' | 'shared' = ownership?.visibility === 'shared' ? 'shared' : 'private';
    const normalizedOverride = normalizeSessionModelOverride(store, bot, ownership?.modelOverride);
    return store.put<Session>('bot_sessions', {
      id: id(),
      version: 1,
      botId,
      title,
      purpose,
      purposeRef,
      ownerPrincipalId,
      visibility,
      ...(normalizedOverride ? { modelOverride: normalizedOverride, modelOverrideUpdatedAt: now } : {}),
      archived: false,
      createdAt: now,
      updatedAt: now,
      nextSeq: 1,
      completedSeq: 0,
    });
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
        return createSession(
          botId,
          title || (purpose === 'schedule' ? 'Schedule run' : 'Delegation'),
          purpose,
          purposeRef,
          ownership,
        ).id;
      }
      const loaded = getSession(botId, existing.id, true);
      if (title && LEGACY_SYSTEM_SESSION_TITLES.has(loaded.title) && loaded.title !== title) {
        store.put<Session>('bot_sessions', { ...loaded, title, version: loaded.version + 1, updatedAt: Date.now() });
      }
      return loaded.id;
    });

  const createChatSession: NonNullable<Domains['createChatSession']> = (botId, customTitle, ownership) =>
    store.transaction(() => {
      active(botId);
      const title = customTitle?.trim().slice(0, 120) || 'New conversation';
      return createSession(botId, title, 'chat', undefined, ownership).id;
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
    return store.put<Message>('messages', {
      ...fields,
      id: fields.id ?? id(),
      botId: session.botId,
      sessionId: session.id,
      seq: session.nextSeq,
      role,
      text: body,
      createdAt: ts,
    });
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
    const contextRefs = retry
      ? sanitizeContextRefsInput(retry.request.input?.contextRefs)
      : sanitizeContextRefsInput(input.contextRefs);
    const {
      origin: explicitOrigin,
      principalId: callerPrincipalId,
      policy: callerPolicy,
    } = resolveCallerOriginAndPolicy(input, extras?.aclStore);
    const clientContext = messageLocation.parseIncomingMobileClientContext(input, explicitOrigin, Boolean(retry));
    const attachedLocation = clientContext?.location;
    const inputText = retry ? retry.request.input?.text : input.text;
    const rawText = optionalText(inputText, 'text', MAX_CONVERSATION_MESSAGE_CHARS);
    const requestedSession = optionalText(input.sessionId, 'sessionId', 200);
    const replyToMessageId = retry
      ? optionalText(retry.request.input?.replyToMessageId, 'replyToMessageId', 200)
      : optionalText(input.replyToMessageId, 'replyToMessageId', 200);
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
      replyToMessageId,
    });

    return store.transaction(() => {
      const previous = store.get<ConversationRequest>('conversation_requests', botId + ':' + key);
      if (previous) {
        if (previous.fingerprint !== fingerprint) throw new HostError('REQUEST_CONFLICT');
        return {
          sessionId: previous.sessionId,
          messageId: previous.messageId,
          runId: previous.runId,
          ...(previous.resolvedAttentionId ? { resolvedAttentionId: previous.resolvedAttentionId } : {}),
        };
      }
      active(botId);
      const session = requestedSession
        ? getSession(botId, requestedSession, true)
        : createSession(
            botId,
            optionalText(input.sessionTitle, 'sessionTitle', 120) ??
              heading(messageLocation.resolveSessionHeadingSource(messageText, headingLocation), 'New conversation'),
            'chat',
            undefined,
            {
              ownerPrincipalId: callerPrincipalId,
              visibility: requestedVisibility,
              modelOverride: sessionModelOverride,
            },
          );
      const oldMessageId = retry?.request.input?.messageId;
      const { effectiveClientContext, persistedLocation } = messageLocation.finalizeSessionMobileLocation({
        clientContext,
        session,
        rawText,
        hasAttachments: rawAttachments.length > 0,
        hasContextRefs: contextRefs.length > 0,
        retryMessageId: oldMessageId,
        isRetry: Boolean(retry),
        existingMessages: () => sessionMessages(botId, session.id),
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
        ? { ...(explicitOrigin ?? {}), retryOf: retry.id, ...(modelOverride ? { switchOnce: true } : {}) }
        : explicitOrigin;
      const run = runs.start({
        requestId: 'conversation:' + botId + ':' + key,
        trigger: 'bot_message',
        executor: { kind: 'bot', id: botId },
        target: { sessionId: session.id },
        input: {
          text: messageText,
          messageId,
          ...(contextRefs.length ? { contextRefs } : {}),
          ...(effectiveReplyToMessageId ? { replyToMessageId: effectiveReplyToMessageId, replyPreview } : {}),
        },
        ...(boundAttachments.length ? { inputRefs: boundAttachments.map((item) => item.id) } : {}),
        ...(modelOverride ? { modelOverride } : {}),
        origin: runOrigin,
      });
      if (effectiveClientContext) setEphemeralRunClientContext(run.id, effectiveClientContext);
      if (!retry) {
        writeMessage(session, 'user', messageText, {
          id: messageId,
          runId: run.id,
          ...(boundAttachments.length ? { attachments: boundAttachments } : {}),
          ...(persistedLocation ? { location: persistedLocation } : {}),
          ...(effectiveReplyToMessageId ? { replyToMessageId: effectiveReplyToMessageId, replyPreview } : {}),
        });
      } else {
        // Re-bind the retried user message and any companion/steered user messages from the failed
        // attempt to the retried run so they stay grouped on the latest run across retries and future turns.
        const currentSessionMsgs = sessionMessages(botId, session.id);
        const retriedTarget = currentSessionMsgs.find((msg) => msg.id === messageId && msg.role === 'user');
        const previousTargetRunId = retriedTarget?.runId;
        const retriedUsers = currentSessionMsgs.filter(
          (msg) =>
            msg.role === 'user' &&
            (msg.id === messageId ||
              msg.runId === retry.id ||
              (previousTargetRunId !== undefined && msg.runId === previousTargetRunId)),
        );
        for (const msg of retriedUsers) {
          store.put<Message>('messages', {
            ...msg,
            runId: run.id,
          });
        }
      }
      const result = { sessionId: session.id, messageId, runId: run.id };
      store.put<ConversationRequest>('conversation_requests', { id: botId + ':' + key, fingerprint, ...result });
      return result;
    });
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
    return store.transaction(() => {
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
      const session =
        existing ?? createSession(params.botId, params.sessionTitle.slice(0, 120), 'channel', params.sessionKey);
      const key = `${params.botId}:${params.requestId}`;
      const fingerprint = digest({ sessionId: session.id, messageText, rawAttachments });
      const previous = store.get<ConversationRequest>('conversation_requests', key);
      if (previous) {
        if (previous.fingerprint !== fingerprint) throw new HostError('REQUEST_CONFLICT');
        return {
          sessionId: previous.sessionId,
          messageId: previous.messageId,
          runId: previous.runId,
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
      const run = runs.start({
        requestId: 'channel:' + params.botId + ':' + params.requestId,
        trigger: 'bot_message',
        executor: { kind: 'bot', id: params.botId },
        target: { sessionId: session.id },
        input: {
          text: messageText,
          messageId,
          ...(params.silentByDefault === true ? { silentByDefault: true } : {}),
        },
        ...(boundAttachments.length ? { inputRefs: boundAttachments.map((item) => item.id) } : {}),
        origin: params.origin,
      });
      writeMessage(session, 'user', messageText, {
        id: messageId,
        runId: run.id,
        ...(boundAttachments.length ? { attachments: boundAttachments } : {}),
      });
      const result = { sessionId: session.id, messageId, runId: run.id };
      store.put<ConversationRequest>('conversation_requests', { id: key, fingerprint, ...result });
      return { ...result, deduped: false };
    });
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
    onSessionDeleted: (sessionId: string) => turnContextSessions.delete(sessionId),
    onScheduleChanged: extras?.onScheduleChanged,
  };
  const resetSessionRuntimeState = (botId: string, sessionId: string) => {
    turnContextSessions.reset(sessionId);
    autoCompactor.resetSessionFailures(sessionId, { removeWorkspaceDocSnapshots: true });
    removeSessionMemorySnapshots(store, sessionId);
    store.remove(STORE_TABLES.harness_sessions, computeHarnessSessionKey(botId, sessionId));
  };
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
    now: nowMs,
  };

  const handlers: Handlers = {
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
    'conversations.list': (input) => {
      const botId = text(input.botId, 'botId', 200);
      get(botId);
      const origin =
        input.origin && typeof input.origin === 'object' && !Array.isArray(input.origin)
          ? (input.origin as Data)
          : undefined;
      const callerPrincipalId =
        typeof origin?.principalId === 'string' && origin.principalId.trim()
          ? origin.principalId.trim()
          : OWNER_PRINCIPAL_ID;
      const rows = queryBotSessions<Session>(store, botId, input.includeArchived === true);
      const botRuns = queryRunsForBot(store, botId);
      const runsBySession = new Map<string, Run[]>();
      for (const run of botRuns) {
        if (isInternalProactiveReflectionRun(run)) continue;
        const sid = run.request.target.sessionId;
        if (!sid) continue;
        const list = runsBySession.get(sid);
        if (list) list.push(run);
        else runsBySession.set(sid, [run]);
      }
      const pendingAttentionByRun = new Map<string, number>();
      for (const att of queryPendingAttentionRecords<Item & { runId?: string; status: string; createdAt: number }>(
        store,
      )) {
        if (typeof att.runId !== 'string') continue;
        pendingAttentionByRun.set(att.runId, (pendingAttentionByRun.get(att.runId) ?? 0) + 1);
      }

      return rows
        .map((row) => {
          const sRuns = runsBySession.get(row.id) ?? [];
          sRuns.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
          const activeRuns = sRuns.filter((r) => !terminal.has(r.status));
          const queuedCount = activeRuns.filter((r) => r.status === 'queued').length;
          const isRunning = activeRuns.length > 0;
          let pendingAttentionCount = 0;
          for (const r of activeRuns) {
            const mapped = pendingAttentionByRun.get(r.id) ?? 0;
            const waitingFallback = r.status === 'waiting_approval' || r.status === 'waiting_input' ? 1 : 0;
            pendingAttentionCount += Math.max(mapped, waitingFallback);
          }
          const latestRun = sRuns[0];
          const principalLastReadAt = resolveSessionReadCursor(row, callerPrincipalId);
          const hasRecentError =
            Boolean(latestRun && latestRun.status === 'failed') &&
            (latestRun?.endedAt ?? latestRun?.createdAt ?? 0) > principalLastReadAt;
          const hasUnreadMessage =
            typeof row.lastAssistantMessageAt === 'number' && row.lastAssistantMessageAt > principalLastReadAt;
          const unreadDone = !isRunning && hasUnreadMessage;
          const state = resolveConversationRuntimeState({
            pendingAttentionCount,
            hasRecentError,
            isRunning,
            unreadDone,
          });
          const runtimeSummary: ConversationRuntimeSummary = {
            state,
            queuedCount,
            pendingAttentionCount,
            unreadDone,
            hasUnreadMessage,
            ...(row.planMode ? { planMode: true } : {}),
            ...(row.pinned ? { pinned: true } : {}),
            ...(hasRecentError && latestRun?.error ? { lastError: latestRun.error } : {}),
          };
          return { ...row, runtimeSummary };
        })
        .sort((a, b) => {
          const pinDiff = (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0);
          if (pinDiff !== 0) return pinDiff;
          return (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
        });
    },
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
      const canCreateShared =
        !callerPolicy || isOwnerPolicy(callerPolicy) || getBotGrantMode(callerPolicy, botId) === 'chat_shared';
      const visibility: 'private' | 'shared' = input.visibility === 'shared' && canCreateShared ? 'shared' : 'private';
      return createSession(botId, optionalText(input.title, 'title', 120) ?? 'New conversation', 'chat', undefined, {
        ownerPrincipalId,
        visibility,
        ...(Object.hasOwn(input, 'modelOverride') ? { modelOverride: selection(input.modelOverride) } : {}),
      });
    },
    'conversations.rename': (input) => changeSession(input, () => ({ title: text(input.title, 'title', 120) })),
    'conversations.setPinned': (input) => applySessionPinned({ store, getSession, now: nowMs }, input),
    'conversations.markRead': (input) => applySessionMarkRead({ store, getSession }, input),
    'conversations.markUnread': (input) => applySessionMarkUnread({ store, getSession }, input),
    'conversations.archive': (input) => {
      const updated = changeSession(input, () => ({ archived: true, pinned: false }));
      autoCompactor.resetSessionFailures(updated.id);
      return updated;
    },
    'conversations.restore': (input) =>
      changeSession(input, (row) => {
        active(row.botId);
        return { archived: false };
      }),
    'conversations.search': (input) => {
      const botId = text(input.botId, 'botId', 200);
      const query = text(input.query, 'query', 200);
      get(botId);
      const scope = new Map(
        store
          .list<Session>('bot_sessions')
          .filter((row) => row.botId === botId && (input.includeArchived === true || !row.archived))
          .map((row) => [row.id, row]),
      );
      const titles = lookupText<Session>(store, 'bot_sessions', botId, query, 'title')
        .filter((row) => scope.has(row.id))
        .map((session) => ({ session }));
      const messages = lookupText<Message>(store, 'messages', botId, query, 'text')
        .filter((row) => scope.has(row.sessionId) && row.botId === botId)
        .map((message) => ({
          session: scope.get(message.sessionId),
          message: messageLocation.stripSharedSessionLocation(scope.get(message.sessionId)!, message),
        }));
      return [...titles, ...messages].slice(0, 100);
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
        for (const run of relatedRuns) {
          store.put<Run>('runs', {
            ...run,
            request: { ...run.request, input: undefined, inputRefs: undefined },
            text: '',
            reasoning: undefined,
            steps: undefined,
            stepNotes: undefined,
            result: undefined,
          });
          (store as Store & { redactRunEvents?(runId: string): void }).redactRunEvents?.(run.id);
        }
        for (const item of store.list('schedule_open_items')) {
          if (item.sessionId === row.id || item.id.startsWith(row.id + ':'))
            store.remove('schedule_open_items', item.id);
        }
        removeSessionMemorySnapshots(store, row.id);
        store.remove('bot_sessions', row.id);
        turnContextSessions.delete(row.id);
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
    'conversations.deleteMessage': (input) =>
      store.transaction(() => {
        const botId = text(input.botId, 'botId', 200);
        const sessionId = text(input.sessionId, 'sessionId', 200);
        const messageId = text(input.messageId, 'messageId', 200);
        active(botId);
        const session = getSession(botId, sessionId, true);
        ensureNoActiveRunForSession(sessionId);
        const target = store.get<Message>('messages', messageId);
        if (!target || target.botId !== botId || target.sessionId !== sessionId)
          throw new HostError('MESSAGE_NOT_FOUND');
        const { policy: delMsgPolicy } = resolveCallerOriginAndPolicy(input, extras?.aclStore);
        if (canCallerMutateBotMemory(delMsgPolicy, botId)) {
          invalidateSources(botId, [messageId]);
        }
        invalidateCompactions(store, botId, [messageId]);
        store.remove('messages', messageId);
        bumpSessionHistoryEpoch(store, session, nowMs());
        resetSessionRuntimeState(botId, sessionId);
        return { messageId };
      }),
    'conversations.editAndResend': (input) => editAndResendBotConversation(conversationOpsDeps, input),
    'conversations.context': (input) => {
      const botId = text(input.botId, 'botId', 200);
      const bot = get(botId);
      const sessionId = optionalText(input.sessionId, 'sessionId', 200);
      const session = sessionId ? getSession(botId, sessionId) : undefined;
      const messages = sessionId ? sessionMessages(botId, sessionId) : [];
      const { principalId: callerPrincipalId, policy: callerPolicy } = resolveCallerOriginAndPolicy(
        input,
        extras?.aclStore,
      );
      const nonOwner = Boolean(callerPolicy && !isOwnerPolicy(callerPolicy));
      const memoryAllowed = !nonOwner || (callerPolicy ? canAccessBotMemory(callerPolicy, botId) : false);
      const workspaceAllowed = !nonOwner || callerPolicy?.capabilities.workspaceBrowseAndDiff === true;
      const allowHostMcpAndCua = !nonOwner || callerPolicy?.capabilities.allowHostMcpAndCua === true;
      const remembered = memoryAllowed ? memory(botId) : { items: [], essentialItems: [], searchableCount: 0 };
      const restrictedNonOwner = nonOwner && !(memoryAllowed && workspaceAllowed && allowHostMcpAndCua);
      const reportedContext = sessionId
        ? latestSessionReportedContext(botId, sessionId, {
            restrictedNonOwner,
            principalId: callerPrincipalId,
          })
        : undefined;
      return inspectSessionContext(store, {
        botId,
        sessionId,
        botName: bot.name,
        botRole: bot.role,
        workspacePath: workspaceAllowed ? bot.workspacePath : undefined,
        selection: session?.modelOverride ?? bot.selection,
        memories: memoryAllowed ? (remembered.essentialItems ?? remembered.items) : [],
        messages,
        lastReportedContextTokens: reportedContext?.tokens,
        liveReported: reportedContext?.live === true,
        planMode: session?.planMode === true,
        searchableMemoryCount: memoryAllowed ? (remembered.searchableCount ?? 0) : 0,
        nonOwner,
        memoryAllowed,
        allowHostMcpAndCua,
      });
    },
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
  };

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
    dataRoot: extras?.dataRoot,
    aclStore: extras?.aclStore,
    getUserProfile: extras?.getUserProfile,
    onTurnSettled: extras?.onTurnSettled,
    onProactiveSettle: extras?.onProactiveSettle,
    getCapabilityProbes: extras?.getCapabilityProbes,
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

  function searchSessionHistory(
    botId: string,
    query: string,
    options?: {
      sessionId?: string;
      excludeSessionId?: string;
      after?: string;
      limit?: number;
      principalPolicy?: PrincipalAclPolicy;
    },
  ) {
    return searchBotSessionHistory(historyDeps, botId, query, options);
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
  ) {
    return store.transaction(() => {
      active(botId);
      const session = getSession(botId, sessionId, true);
      const boundAttachments =
        attachmentIds?.length && attachments ? attachments.bindToSession(botId, sessionId, attachmentIds) : [];
      return writeMessage(session, 'user', body, {
        runId,
        steered: true,
        ...(boundAttachments.length ? { attachments: boundAttachments } : {}),
      });
    });
  }

  /**
   * Appends an idempotent system result card for a settled background BOT delegation
   * into the parent conversation so users see outcomes inline without hunting through Runs.
   */
  function appendDelegationResult(
    botId: string,
    sessionId: string,
    payload: DelegationResultMeta,
    resultAttachments?: AttachmentMeta[],
  ) {
    return store.transaction(() => {
      const bot = store.get<Bot>('bots', botId);
      if (!bot) return undefined;
      const session = store.get<Session>('bot_sessions', sessionId);
      if (!session || session.botId !== botId) return undefined;
      const existing = sessionMessages(botId, sessionId).find(
        (msg) =>
          msg.kind === 'delegation_result' &&
          msg.delegation?.taskId === payload.taskId &&
          (!payload.childRunId || !msg.delegation?.childRunId || msg.delegation.childRunId === payload.childRunId),
      );
      if (existing) return existing;
      const formattedError = payload.error?.trim()
        ? formatDelegationSystemErrorSummary(payload.error, payload.errorDetail)
        : '';
      const summary = payload.resultExcerpt?.trim() || formattedError || payload.requestSummary;
      const body = `[${payload.targetBotName} · ${payload.status}] ${summary}`.slice(0, 1200);
      return writeMessage(session, 'system', body, {
        kind: 'delegation_result',
        delegation: payload,
        runId: payload.childRunId,
        ...(resultAttachments?.length ? { attachments: resultAttachments } : {}),
      });
    });
  }

  function appendHandoffMessage(botId: string, sessionId: string, summary: string) {
    return store.transaction(() => {
      active(botId);
      const session = getSession(botId, sessionId, true);
      const clean = redactSecretTokens(summary.trim()).slice(0, 2000);
      if (!clean) return undefined;
      return writeMessage(session, 'system', clean, { kind: 'handoff' });
    });
  }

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
    readSessionHistory,
    appendSteeredMessage,
    appendDelegationResult,
    appendHandoffMessage,
    listUnreadScheduleDigests,
    recordWarmPrefixSnapshot: autoCompactor.recordWarmPrefixSnapshot,
    close: autoCompactor.dispose,
  };
}

export type Bots = ReturnType<typeof createBots>;
