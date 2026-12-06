import { existsSync } from 'node:fs';
import { normalizeAvatarTone, type EntityAvatarConfig } from '@tidehand/avatar-kit';
import { normalizeMobileClientContext, type ProactiveFeedbackUiBlock } from '@tidehand/remote-protocol';
import { normalizeBrowserProfileBinding } from '../../shared/browser';
import {
  HostError,
  type Data,
  type Handlers,
  type Item,
  type PreparedRun,
  type Run,
  type Runs,
  type Store,
} from '../../shared/host';
import type { Attachments } from './attachments';
import { ensureDefaultBotWorkspace, isDefaultBotWorkspace, rollbackCreatedBotWorkspace } from './bot-workspace';
import { setEphemeralRunClientContext } from './device-location-tool';
import { OWNER_PRINCIPAL_ID, type PrincipalAclPolicy, type RemoteAclStore } from '../remote/acl';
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
  optionalText,
  read,
  requestId,
  selection,
  terminal,
  text,
  version,
} from './common';
import {
  extractReportedContextTokens,
  inspectSessionContext,
  invalidateCompactions,
  latestCompaction,
  persistCompaction,
  selectEligibleCompactionMessages,
  type CompactionSummarizer,
} from './context';
import {
  renderMentionDisplayText,
  resolveConversationRuntimeState,
  type ConversationRuntimeSummary,
} from '@tidehand/composer-kit';
import type { RunCapabilityProbes } from '../capabilities/evaluate-run';
import type { MemorySnapshot } from '../context/memory-helpers';
import { removeSessionMemorySnapshots } from './memory-prompt';
import { createBotAutoCompactor } from './bots/auto-compaction';
import { deleteBotCascade, previewBotDeletion } from './bots/bot-deletion';
import {
  commitBotConversationRewind,
  ensureNoActiveRunForBotSession,
  exportBotConversationMarkdown,
  forkBotConversation,
  previewBotConversationRewind,
} from './bots/conversation-ops';
import { createBotRunLifecycle } from './bots/run-lifecycle';
import { createScheduleDigestStore } from './bots/schedule-digests';
import { readBotSessionHistory, searchBotSessionHistory } from './bots/session-history';
import {
  normalizeAutoCompactThreshold,
  normalizeAvatarColor,
  normalizeBotAvatar,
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
    onTurnSettled?: (botId: string, sessionId: string) => void;
    onPreCompaction?: (botId: string) => void;
    onSessionBoundary?: (botId: string) => void;
    onProactiveSettle?: (run: Run) => {
      suppressChatMessage?: boolean;
      deferredToBriefing?: boolean;
      feedbackBlock?: ProactiveFeedbackUiBlock;
      urgent?: boolean;
    };
    onBotDeleted?: (botId: string) => void;
    getCapabilityProbes?: () => RunCapabilityProbes | undefined;
  },
) {
  const scheduleDigests = createScheduleDigestStore(store);
  const { listUnreadScheduleDigests } = scheduleDigests;
  const get = (botId: string) => read<Bot>(store, 'bots', botId, 'BOT_NOT_FOUND');

  // DEC-01 Option A: smoothly migrate legacy non-archived BOTs that use an isolated default
  // sandbox directory and never had an explicit `permissionPolicy` set from `ask` -> `workspace_auto`.
  // BOTs bound to custom external directories or dedicated family principals remain untouched.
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
    ownership?: { ownerPrincipalId?: string; visibility?: 'private' | 'shared' },
  ) {
    active(botId);
    const now = Date.now();
    const ownerPrincipalId =
      typeof ownership?.ownerPrincipalId === 'string' && ownership.ownerPrincipalId.trim()
        ? ownership.ownerPrincipalId.trim()
        : OWNER_PRINCIPAL_ID;
    const visibility: 'private' | 'shared' = ownership?.visibility === 'shared' ? 'shared' : 'private';
    return store.put<Session>('bot_sessions', {
      id: id(),
      version: 1,
      botId,
      title,
      purpose,
      purposeRef,
      ownerPrincipalId,
      visibility,
      archived: false,
      createdAt: now,
      updatedAt: now,
      nextSeq: 1,
      completedSeq: 0,
    });
  }

  const LEGACY_SYSTEM_SESSION_TITLES = new Set(['Scheduled conversation', 'Flow conversation']);

  function ensureSession(botId: string, purpose: 'schedule' | 'call', purposeRef: string, customTitle?: string) {
    return store.transaction(() => {
      active(botId);
      const preferredTitle = customTitle?.trim().slice(0, 120);
      const fallbackTitle = purpose === 'schedule' ? 'Schedule run' : 'Delegation';
      const existing = store
        .list<Session>('bot_sessions')
        .find((row) => row.botId === botId && row.purpose === purpose && row.purposeRef === purposeRef);
      if (existing) {
        const loaded = getSession(botId, existing.id, true);
        if (preferredTitle && LEGACY_SYSTEM_SESSION_TITLES.has(loaded.title) && loaded.title !== preferredTitle) {
          store.put<Session>('bot_sessions', {
            ...loaded,
            title: preferredTitle,
            version: loaded.version + 1,
            updatedAt: Date.now(),
          });
        }
        return loaded.id;
      }
      return createSession(botId, preferredTitle || fallbackTitle, purpose, purposeRef).id;
    });
  }

  function writeMessage(session: Session, role: Message['role'], body: string, fields: Partial<Message> = {}) {
    const completedSeq = fields.completedSeq ?? session.completedSeq;
    store.put<Session>('bot_sessions', {
      ...session,
      nextSeq: session.nextSeq + 1,
      completedSeq,
      updatedAt: Date.now(),
    });
    return store.put<Message>('messages', {
      ...fields,
      id: fields.id ?? id(),
      botId: session.botId,
      sessionId: session.id,
      seq: session.nextSeq,
      role,
      text: body,
      createdAt: Date.now(),
    });
  }

  function latestSessionReportedTokens(botId: string, sessionId: string): number | undefined {
    const compaction = latestCompaction(store, botId, sessionId);
    const db = (store as Store & { db?: import('node:sqlite').DatabaseSync }).db;
    let recent: Run | undefined;
    if (db) {
      const row = db
        .prepare(
          `SELECT body FROM records
           WHERE scope = 'runs'
             AND json_extract(body, '$.request.executor.kind') = 'bot'
             AND json_extract(body, '$.request.executor.id') = ?
             AND json_extract(body, '$.request.target.sessionId') = ?
             AND json_extract(body, '$.status') = 'succeeded'
           ORDER BY COALESCE(json_extract(body, '$.endedAt'), json_extract(body, '$.createdAt')) DESC
           LIMIT 1`,
        )
        .get(botId, sessionId) as { body?: string } | undefined;
      if (row?.body) recent = JSON.parse(row.body) as Run;
    } else {
      recent = store
        .list<Run>('runs')
        .filter(
          (r) =>
            r.request.executor.kind === 'bot' &&
            r.request.executor.id === botId &&
            r.request.target.sessionId === sessionId &&
            r.status === 'succeeded',
        )
        .sort((a, b) => (b.endedAt ?? b.createdAt) - (a.endedAt ?? a.createdAt))[0];
    }
    if (!recent) return undefined;
    // Ignore stale pre-compaction reported token counts until a newer turn completes after compaction.
    if (compaction && compaction.createdAt >= (recent.endedAt ?? recent.createdAt)) {
      return undefined;
    }
    return extractReportedContextTokens(recent.usage ?? (recent.result?.usage as Data | undefined));
  }

  function submit(input: Data, retry?: Run) {
    const botId = text(input.botId, 'botId', 200);
    const key = requestId(input);
    const rawAttachments = Array.isArray(input.attachmentIds)
      ? input.attachmentIds.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : (retry?.request.inputRefs ?? []);
    const contextRefs = retry
      ? sanitizeContextRefsInput(retry.request.input?.contextRefs)
      : sanitizeContextRefsInput(input.contextRefs);
    const rawText = retry ? optionalText(retry.request.input?.text, 'text') : optionalText(input.text, 'text');
    if (!rawText && !rawAttachments.length) throw new HostError('INVALID_FIELD', { field: 'text' });
    const messageText = rawText ?? (rawAttachments.length ? 'Please inspect the attached files.' : '');
    const requestedSession = optionalText(input.sessionId, 'sessionId', 200);
    const replyToMessageId = retry
      ? optionalText(retry.request.input?.replyToMessageId, 'replyToMessageId', 200)
      : optionalText(input.replyToMessageId, 'replyToMessageId', 200);
    const modelOverride = Object.hasOwn(input, 'modelOverride') ? selection(input.modelOverride) : undefined;
    const explicitOrigin =
      input.origin && typeof input.origin === 'object' && !Array.isArray(input.origin)
        ? (input.origin as Data)
        : undefined;
    const callerPrincipalId =
      typeof explicitOrigin?.principalId === 'string' && explicitOrigin.principalId.trim()
        ? explicitOrigin.principalId.trim()
        : OWNER_PRINCIPAL_ID;
    const requestedVisibility: 'private' | 'shared' = input.visibility === 'shared' ? 'shared' : 'private';
    const fingerprint = digest({
      requestedSession,
      messageText,
      retry: retry?.id,
      modelOverride,
      rawAttachments,
      replyToMessageId,
    });

    return store.transaction(() => {
      const previous = store.get<ConversationRequest>('conversation_requests', botId + ':' + key);
      if (previous) {
        if (previous.fingerprint !== fingerprint) throw new HostError('REQUEST_CONFLICT');
        return { sessionId: previous.sessionId, messageId: previous.messageId, runId: previous.runId };
      }
      active(botId);
      const session = requestedSession
        ? getSession(botId, requestedSession, true)
        : createSession(
            botId,
            optionalText(input.sessionTitle, 'sessionTitle', 120) ??
              heading(renderMentionDisplayText(messageText), 'New conversation'),
            'chat',
            undefined,
            { ownerPrincipalId: callerPrincipalId, visibility: requestedVisibility },
          );
      const oldMessageId = retry?.request.input?.messageId;
      if (
        retry &&
        (typeof oldMessageId !== 'string' ||
          !sessionMessages(botId, session.id).some((message) => message.id === oldMessageId && message.role === 'user'))
      ) {
        throw new HostError('MESSAGE_NOT_FOUND');
      }
      let replyPreview: string | undefined;
      if (replyToMessageId) {
        const target = sessionMessages(botId, session.id).find((msg) => msg.id === replyToMessageId);
        if (!target) throw new HostError('MESSAGE_NOT_FOUND');
        replyPreview = renderMentionDisplayText(target.text).replace(/\s+/g, ' ').trim().slice(0, 180);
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
      const clientContext =
        !retry && explicitOrigin?.kind === 'remote_mobile' && Object.hasOwn(input, 'clientContext')
          ? normalizeMobileClientContext(input.clientContext)
          : null;
      const run = runs.start({
        requestId: 'conversation:' + botId + ':' + key,
        trigger: 'bot_message',
        executor: { kind: 'bot', id: botId },
        target: { sessionId: session.id },
        input: {
          text: messageText,
          messageId,
          ...(contextRefs.length ? { contextRefs } : {}),
          ...(replyToMessageId ? { replyToMessageId, replyPreview } : {}),
        },
        ...(boundAttachments.length ? { inputRefs: boundAttachments.map((item) => item.id) } : {}),
        ...(modelOverride ? { modelOverride } : {}),
        origin: runOrigin,
      });
      if (clientContext) {
        // Keep mobile context (especially precise GPS coordinates) strictly in memory for this run only.
        setEphemeralRunClientContext(run.id, clientContext);
      }
      if (!retry) {
        writeMessage(session, 'user', messageText, {
          id: messageId,
          runId: run.id,
          ...(boundAttachments.length ? { attachments: boundAttachments } : {}),
          ...(replyToMessageId ? { replyToMessageId, replyPreview } : {}),
        });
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
    const rawText = optionalText(params.text, 'text');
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
        return { sessionId: previous.sessionId, messageId: previous.messageId, runId: previous.runId };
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
      return result;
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

  const countUnreadForBot = (botId: string): number => {
    let unread = 0;
    for (const sess of store.list<Session>('bot_sessions')) {
      if (sess.botId !== botId || sess.archived || sess.purpose !== 'chat') continue;
      if (sess.lastAssistantMessageAt && (!sess.lastReadAt || sess.lastAssistantMessageAt > sess.lastReadAt)) {
        unread += 1;
      }
    }
    return unread;
  };

  const deletionDeps = {
    store,
    getBot: get,
    dataRoot: extras?.dataRoot,
    onBotDeleted: (id: string) => {
      autoCompactor.forgetBot(id);
      extras?.onBotDeleted?.(id);
    },
    onScheduleChanged: extras?.onScheduleChanged,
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
    turnChanges: extras?.turnChanges,
    aclStore: extras?.aclStore,
    getUserProfile: extras?.getUserProfile,
  };

  const handlers: Handlers = {
    'bots.list': (input) => {
      const unreadByBot = new Map<string, number>();
      for (const sess of store.list<Session>('bot_sessions')) {
        if (sess.archived || sess.purpose !== 'chat') continue;
        if (sess.lastAssistantMessageAt && (!sess.lastReadAt || sess.lastAssistantMessageAt > sess.lastReadAt)) {
          unreadByBot.set(sess.botId, (unreadByBot.get(sess.botId) ?? 0) + 1);
        }
      }
      return store
        .list<Bot>('bots')
        .filter((row) => input.includeArchived === true || !row.archived)
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .map((row) => ({ ...row, unreadCount: unreadByBot.get(row.id) ?? 0 }));
    },
    'bots.get': (input) => {
      const bot = get(text(input.id ?? input.botId, 'botId', 200));
      return { ...bot, unreadCount: countUnreadForBot(bot.id) };
    },
    'bots.save': (input) => {
      let createdDefaultDir: string | undefined;
      let upgradedToTrustedBotId: string | undefined;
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
          const rawAvatar = Object.hasOwn(input, 'avatar') ? normalizeBotAvatar(input.avatar) : previous?.avatar;
          const explicitColor = Object.hasOwn(input, 'avatarColor')
            ? normalizeAvatarColor(input.avatarColor)
            : previous?.avatarColor
              ? normalizeAvatarTone(previous.avatarColor)
              : undefined;
          // Keep structured `avatar.tone` and legacy `avatarColor` synchronized.
          const avatar =
            rawAvatar && explicitColor && !Object.hasOwn(input, 'avatar')
              ? ({ ...rawAvatar, tone: explicitColor } as EntityAvatarConfig)
              : rawAvatar;
          const avatarColor = avatar ? avatar.tone : explicitColor;
          let workspacePath = Object.hasOwn(input, 'workspacePath')
            ? normalizeWorkspacePath(input.workspacePath)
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
          const starterPrompts = Object.hasOwn(input, 'starterPrompts')
            ? normalizeStarterPrompts(input.starterPrompts)
            : previous?.starterPrompts;
          const dedicatedPrincipalId = Object.hasOwn(input, 'dedicatedPrincipalId')
            ? optionalText(input.dedicatedPrincipalId, 'dedicatedPrincipalId', 128)
            : previous?.dedicatedPrincipalId;
          const groupId = Object.hasOwn(input, 'groupId')
            ? optionalText(input.groupId, 'groupId', 200)
            : previous?.groupId;
          if (previous && previous.permissionPolicy !== 'trusted' && permissionPolicy === 'trusted') {
            upgradedToTrustedBotId = nextId;
          }
          return store.put<Bot>('bots', {
            id: nextId,
            version: (previous?.version ?? 0) + 1,
            name: text(input.name, 'name', 120),
            role: text(input.role ?? input.instructions, 'role'),
            ...(summary !== undefined ? { summary } : {}),
            ...(avatarColor !== undefined ? { avatarColor } : {}),
            ...(avatar !== undefined ? { avatar } : {}),
            ...(workspacePath !== undefined ? { workspacePath } : {}),
            permissionPolicy,
            ...(permissionPolicyExplicit ? { permissionPolicyExplicit: true } : {}),
            ...(allowWebSearch ? { allowWebSearch: true } : {}),
            allowShell,
            ...(browserProfile !== undefined ? { browserProfile } : {}),
            ...(autoCompactThreshold !== undefined ? { autoCompactThreshold } : {}),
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
        const next: Bot = {
          ...bot,
          version: bot.version + 1,
          updatedAt: Date.now(),
        };
        if (allowWebSearch) next.allowWebSearch = true;
        else delete next.allowWebSearch;
        return store.put<Bot>('bots', next);
      }),
    'bots.setAllowShell': (input) =>
      store.transaction(() => {
        const bot = active(text(input.id ?? input.botId, 'botId', 200));
        if (input.expectedVersion !== undefined) version(bot, input.expectedVersion);
        const allowShell = bool(input.allowShell, 'allowShell');
        const next: Bot = {
          ...bot,
          allowShell,
          version: bot.version + 1,
          updatedAt: Date.now(),
        };
        return store.put<Bot>('bots', next);
      }),
    'bots.setNotificationLevel': (input) =>
      store.transaction(() => {
        const bot = active(text(input.id ?? input.botId, 'botId', 200));
        if (input.expectedVersion !== undefined) version(bot, input.expectedVersion);
        const rawLevel = input.level ?? input.notificationLevel;
        const notificationLevel =
          rawLevel === 'all' || rawLevel === 'needs_me' || rawLevel === 'muted'
            ? rawLevel
            : rawLevel === null || rawLevel === '' || rawLevel === 'inherit'
              ? undefined
              : (() => {
                  throw new HostError('INVALID_FIELD', { field: 'notificationLevel' });
                })();
        const next: Bot = {
          ...bot,
          ...(notificationLevel ? { notificationLevel } : { notificationLevel: undefined }),
          version: bot.version + 1,
          updatedAt: Date.now(),
        };
        if (!notificationLevel) delete next.notificationLevel;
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
          return store.put<Bot>('bots', {
            ...bot,
            workspacePath: provisioned.path,
            version: bot.version + 1,
            updatedAt: Date.now(),
          });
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
          const principalLastReadAt =
            callerPrincipalId === OWNER_PRINCIPAL_ID
              ? Math.max(row.lastReadAt ?? 0, row.readByPrincipal?.[OWNER_PRINCIPAL_ID] ?? 0)
              : (row.readByPrincipal?.[callerPrincipalId] ?? 0);
          const hasRecentError =
            Boolean(latestRun && latestRun.status === 'failed') &&
            (latestRun?.endedAt ?? latestRun?.createdAt ?? 0) > principalLastReadAt;
          const unreadDone =
            !isRunning &&
            typeof row.lastAssistantMessageAt === 'number' &&
            row.lastAssistantMessageAt > principalLastReadAt;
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
      getSession(botId, sessionId);
      const limit = input.limit === undefined ? 50 : integer(input.limit, 'limit', 1, 200);
      const beforeSeq =
        input.beforeSeq === undefined ? Infinity : integer(input.beforeSeq, 'beforeSeq', 1, Number.MAX_SAFE_INTEGER);
      return querySessionMessagesPage<Message>(store, botId, sessionId, beforeSeq, limit);
    },
    'conversations.create': (input) => {
      const origin =
        input.origin && typeof input.origin === 'object' && !Array.isArray(input.origin)
          ? (input.origin as Data)
          : undefined;
      const ownerPrincipalId =
        typeof origin?.principalId === 'string' && origin.principalId.trim()
          ? origin.principalId.trim()
          : OWNER_PRINCIPAL_ID;
      const visibility: 'private' | 'shared' = input.visibility === 'shared' ? 'shared' : 'private';
      return createSession(
        text(input.botId, 'botId', 200),
        optionalText(input.title, 'title', 120) ?? 'New conversation',
        'chat',
        undefined,
        { ownerPrincipalId, visibility },
      );
    },
    'conversations.rename': (input) => changeSession(input, () => ({ title: text(input.title, 'title', 120) })),
    'conversations.setPinned': (input) =>
      store.transaction(() => {
        const botId = text(input.botId, 'botId', 200);
        const sessionId = text(input.sessionId, 'sessionId', 200);
        if (typeof input.pinned !== 'boolean') {
          throw new HostError('INVALID_FIELD', { field: 'pinned', reason: 'Expected boolean.' });
        }
        const session = getSession(botId, sessionId);
        return store.put<Session>('bot_sessions', {
          ...session,
          pinned: input.pinned,
          version: session.version + 1,
          updatedAt: Date.now(),
        });
      }),
    'conversations.markRead': (input) =>
      store.transaction(() => {
        const botId = text(input.botId, 'botId', 200);
        const sessionId = text(input.sessionId, 'sessionId', 200);
        const origin =
          input.origin && typeof input.origin === 'object' && !Array.isArray(input.origin)
            ? (input.origin as Data)
            : undefined;
        const callerPrincipalId =
          typeof origin?.principalId === 'string' && origin.principalId.trim()
            ? origin.principalId.trim()
            : OWNER_PRINCIPAL_ID;
        const session = getSession(botId, sessionId);
        const now = Date.now();
        const watermark = Math.max(now, session.lastAssistantMessageAt ?? 0);
        const readByPrincipal = {
          ...(session.readByPrincipal ?? {}),
          [callerPrincipalId]: watermark,
        };
        return store.put<Session>('bot_sessions', {
          ...session,
          ...(callerPrincipalId === OWNER_PRINCIPAL_ID ? { lastReadAt: watermark } : {}),
          readByPrincipal,
        });
      }),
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
        .map((message) => ({ session: scope.get(message.sessionId), message }));
      return [...titles, ...messages].slice(0, 100);
    },
    'conversations.deletePreview': (input) => {
      const row = getSession(text(input.botId, 'botId', 200), text(input.sessionId, 'sessionId', 200));
      const sources = new Set(sourceIds(row.botId, row.id));
      const memories = store
        .list('memories')
        .filter(
          (item) =>
            item.botId === row.botId &&
            Array.isArray(item.sourceRefs) &&
            item.sourceRefs.some((ref) => sources.has(ref)),
        );
      const schedules = store.list('schedules').filter((item) => item.sessionId === row.id);
      return {
        sessionId: row.id,
        version: row.version,
        messages: sources.size - 1,
        memoryIds: memories.map((item) => item.id),
        scheduleIds: schedules.map((item) => item.id),
      };
    },
    'conversations.delete': (input) =>
      store.transaction(() => {
        const botId = text(input.botId, 'botId', 200);
        const row = getSession(botId, text(input.sessionId, 'sessionId', 200));
        version(row, input.expectedVersion);
        if (input.confirmed !== true) throw new HostError('CONFIRM_REQUIRED');
        const relatedRuns = store.list<Run>('runs').filter((run) => run.request.target.sessionId === row.id);
        if (relatedRuns.some((run) => !terminal.has(run.status))) throw new HostError('CONVERSATION_BUSY');
        const ids = sourceIds(botId, row.id);
        invalidateSources(botId, ids);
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
        autoCompactor.resetSessionFailures(row.id, { removeWorkspaceDocSnapshots: true });
        return { sessionId: row.id };
      }),
    'conversations.setPlanMode': (input) =>
      store.transaction(() => {
        const botId = text(input.botId, 'botId', 200);
        const sessionId = text(input.sessionId, 'sessionId', 200);
        if (typeof input.enabled !== 'boolean') {
          throw new HostError('INVALID_FIELD', { field: 'enabled', reason: 'Expected boolean.' });
        }
        active(botId);
        const session = getSession(botId, sessionId, true);
        return store.put<Session>('bot_sessions', {
          ...session,
          planMode: input.enabled,
          version: session.version + 1,
          updatedAt: Date.now(),
        });
      }),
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
        invalidateSources(botId, [messageId]);
        invalidateCompactions(store, botId, [messageId]);
        store.remove('messages', messageId);
        store.put<Session>('bot_sessions', {
          ...session,
          historyEpoch: (session.historyEpoch ?? 0) + 1,
          updatedAt: Date.now(),
        });
        return { messageId };
      }),
    'conversations.editAndResend': (input) =>
      store.transaction(() => {
        const botId = text(input.botId, 'botId', 200);
        const sessionId = text(input.sessionId, 'sessionId', 200);
        const messageId = text(input.messageId, 'messageId', 200);
        const nextText = text(input.text, 'text');
        const key = requestId(input);
        active(botId);
        const session = getSession(botId, sessionId, true);
        ensureNoActiveRunForSession(sessionId);
        const messages = sessionMessages(botId, sessionId);
        const targetUser = messages.find((msg) => msg.id === messageId && msg.role === 'user');
        if (!targetUser) throw new HostError('MESSAGE_NOT_FOUND');

        // Remove all messages generated after this user message (supports editing both the latest
        // and earlier historical user turns cleanly, truncating downstream turns & invalidating memories).
        const toRemove = messages.filter((msg) => msg.seq > targetUser.seq);
        const invalidated = [messageId, ...toRemove.map((msg) => msg.id)];
        invalidateSources(botId, invalidated);
        invalidateCompactions(store, botId, invalidated);
        for (const msg of toRemove) store.remove('messages', msg.id);

        const attachmentIds = Array.isArray(input.attachmentIds)
          ? input.attachmentIds.filter((item): item is string => typeof item === 'string')
          : (targetUser.attachments?.map((a) => a.id) ?? []);
        const boundAttachments =
          attachmentIds.length && attachments
            ? attachments.bindToSession(botId, sessionId, attachmentIds)
            : (targetUser.attachments ?? []);

        const editOrigin =
          input.origin && typeof input.origin === 'object' && !Array.isArray(input.origin)
            ? (input.origin as Data)
            : undefined;
        const run = runs.start({
          requestId: 'conversation:edit:' + botId + ':' + key,
          trigger: 'bot_message',
          executor: { kind: 'bot', id: botId },
          target: { sessionId },
          input: {
            text: nextText,
            messageId,
            ...(targetUser.replyToMessageId
              ? { replyToMessageId: targetUser.replyToMessageId, replyPreview: targetUser.replyPreview }
              : {}),
          },
          ...(boundAttachments.length ? { inputRefs: boundAttachments.map((item) => item.id) } : {}),
          origin: { ...(editOrigin ?? {}), editedMessageId: messageId },
        });
        store.put<Message>('messages', {
          ...targetUser,
          text: nextText,
          runId: run.id,
          ...(boundAttachments.length ? { attachments: boundAttachments } : {}),
        });
        store.put<Session>('bot_sessions', {
          ...session,
          historyEpoch: (session.historyEpoch ?? 0) + 1,
          updatedAt: Date.now(),
        });
        return { sessionId, messageId, runId: run.id, truncatedCount: toRemove.length };
      }),
    'conversations.context': (input) => {
      const botId = text(input.botId, 'botId', 200);
      const bot = get(botId);
      const sessionId = optionalText(input.sessionId, 'sessionId', 200);
      let messages: Message[] = [];
      let planMode = false;
      if (sessionId) {
        const s = getSession(botId, sessionId);
        planMode = s.planMode === true;
        messages = sessionMessages(botId, sessionId);
      }
      const remembered = memory(botId);
      return inspectSessionContext(store, {
        botId,
        sessionId,
        botName: bot.name,
        botRole: bot.role,
        workspacePath: bot.workspacePath,
        selection: bot.selection,
        memories: remembered.essentialItems ?? remembered.items,
        messages,
        lastReportedContextTokens: sessionId ? latestSessionReportedTokens(botId, sessionId) : undefined,
        planMode,
        searchableMemoryCount: remembered.searchableCount ?? 0,
      });
    },
    'conversations.compact': async (input) => {
      const botId = text(input.botId, 'botId', 200);
      const sessionId = text(input.sessionId, 'sessionId', 200);
      const instructions = optionalText(input.instructions, 'instructions', 500);
      return autoCompactor.trackManualCompaction(sessionId, async () => {
        const botSnapshot = active(botId);
        getSession(botId, sessionId, true);
        ensureNoActiveRunForSession(sessionId);
        const snapshotMessages = sessionMessages(botId, sessionId);
        const latestBefore = latestCompaction(store, botId, sessionId);
        const uncompactedBefore = latestBefore
          ? snapshotMessages.filter((m) => m.seq > latestBefore.coveredUntilSeq)
          : snapshotMessages;
        const eligibleBefore = selectEligibleCompactionMessages(uncompactedBefore, 0);
        if (eligibleBefore.length < 2) throw new HostError('NOTHING_TO_COMPACT');
        const beforeHistoryEpoch = botSnapshot.historyEpoch;
        const beforeCompactionId = latestBefore?.id;
        const targetMaxSeq = eligibleBefore[eligibleBefore.length - 1]!.seq;
        const eligibleIds = eligibleBefore.map((m) => m.id);

        let summaryOverride: string | undefined;
        const summarizer = extras?.getCompactionSummarizer?.();
        if (summarizer) {
          try {
            summaryOverride = await summarizer({
              botId: botSnapshot.id,
              botName: botSnapshot.name,
              selection: botSnapshot.selection,
              messages: eligibleBefore,
              instructions,
            });
          } catch {
            summaryOverride = undefined;
          }
        }

        return store.transaction(() => {
          const bot = active(botId);
          const session = getSession(botId, sessionId, true);
          ensureNoActiveRunForSession(sessionId);
          const messages = sessionMessages(botId, sessionId);
          const latest = latestCompaction(store, botId, sessionId);
          const liveIds = new Set(messages.map((m) => m.id));
          if (
            bot.historyEpoch !== beforeHistoryEpoch ||
            latest?.id !== beforeCompactionId ||
            eligibleIds.some((idVal) => !liveIds.has(idVal))
          ) {
            throw new HostError('CONVERSATION_BUSY');
          }
          // Restrict compaction strictly to the exact messages summarized before `await summarizer()`
          // so any concurrent turn that arrived after targetMaxSeq is never silently swallowed.
          const uncompacted = messages.filter(
            (m) => (!latest || m.seq > latest.coveredUntilSeq) && m.seq <= targetMaxSeq,
          );
          const remembered = memory(botId);
          const before = inspectSessionContext(store, {
            botId,
            sessionId,
            botName: bot.name,
            botRole: bot.role,
            workspacePath: bot.workspacePath,
            selection: bot.selection,
            memories: remembered.essentialItems ?? remembered.items,
            messages,
            lastReportedContextTokens: latestSessionReportedTokens(botId, sessionId),
          });
          const compaction = persistCompaction(store, {
            botId,
            sessionId,
            messages: uncompacted,
            beforeTokens: before.usedTokens,
            instructions,
            summaryOverride,
          });
          writeMessage(session, 'system', compaction.summary, {
            kind: 'compaction',
            compaction: {
              beforeTokens: compaction.beforeTokens,
              afterTokens: compaction.afterTokens,
              coveredUntilSeq: compaction.coveredUntilSeq,
            },
          });
          // Per-session compaction invalidates only this session via `compaction.id` without
          // disturbing sibling sessions' `contextFingerprint` or active prepared runs.
          autoCompactor.resetSessionFailures(sessionId);
          return compaction;
        });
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
  });

  function validatePrepared(run: Run, prepared: PreparedRun) {
    const bot = active(run.request.executor.id);
    const sessionId = text(run.request.target.sessionId, 'sessionId', 200);
    const session = getSession(bot.id, sessionId, true);
    if (prepared.metadata?.botVersion !== bot.version || prepared.metadata?.historyEpoch !== bot.historyEpoch)
      throw new HostError('BOT_CONTEXT_CHANGED');
    if (
      typeof prepared.metadata?.sessionHistoryEpoch === 'number' &&
      prepared.metadata.sessionHistoryEpoch !== (session.historyEpoch ?? 0)
    ) {
      throw new HostError('BOT_CONTEXT_CHANGED');
    }
    if (prepared.metadata && Object.hasOwn(prepared.metadata, 'compactionId')) {
      const preparedCompactionId =
        typeof prepared.metadata.compactionId === 'string' ? prepared.metadata.compactionId : null;
      const latestCompactionId = latestCompaction(store, bot.id, sessionId)?.id ?? null;
      if (preparedCompactionId !== latestCompactionId) {
        throw new HostError('BOT_CONTEXT_CHANGED');
      }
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

  function readSessionHistory(
    botId: string,
    sessionId: string,
    options?: {
      aroundMessageId?: string;
      offset?: number;
      limit?: number;
      principalPolicy?: PrincipalAclPolicy;
    },
  ) {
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
  function appendDelegationResult(botId: string, sessionId: string, payload: DelegationResultMeta) {
    return store.transaction(() => {
      const bot = store.get<Bot>('bots', botId);
      if (!bot) return undefined;
      const session = store.get<Session>('bot_sessions', sessionId);
      if (!session || session.botId !== botId) return undefined;
      const existing = sessionMessages(botId, sessionId).find(
        (msg) => msg.kind === 'delegation_result' && msg.delegation?.taskId === payload.taskId,
      );
      if (existing) return existing;
      const summary = payload.resultExcerpt?.trim() || payload.error?.trim() || payload.requestSummary;
      const body = `[${payload.targetBotName} · ${payload.status}] ${summary}`.slice(0, 1200);
      return writeMessage(session, 'system', body, {
        kind: 'delegation_result',
        delegation: payload,
        runId: payload.childRunId,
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

  return {
    handlers,
    get,
    active,
    getSession,
    ensureSession,
    submit,
    submitChannelMessage,
    prepare,
    validatePrepared,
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
