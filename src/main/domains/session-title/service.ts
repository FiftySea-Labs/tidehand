import { DEFAULT_SESSION_TITLE, isDefaultSessionTitle, type SessionTitleSource } from '@tidehand/remote-protocol';
import {
  HostError,
  type Execution,
  type Item,
  type ModelSelection,
  type Models,
  type PromptMessage,
  type Store,
} from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { savedDefaultSelection } from '../../models/settings';
import { queryAllSessionMessages } from '../../storage/indexed-queries';
import { id } from '../common';
import type { Bot, Message, Session } from '../bots/types';
import {
  GROUP_CHATS_TABLE,
  GROUP_MESSAGES_TABLE,
  GROUP_SESSIONS_TABLE,
  type GroupChat,
  type GroupMessage,
  type GroupSession,
} from '../group-chat-types';
import {
  AUTO_TITLE_MAX_CHARS,
  derivePlaceholderTitle,
  formatPrefixedSessionTitle,
  isLowSignalGreeting,
  validateGeneratedTitle,
  type PlaceholderTitleInput,
} from './heuristics';
import { buildAutoTitleMessages, buildRegenerateTitleMessages } from './prompt';

const TITLE_TIMEOUT_MS = 12_000;
const TITLE_MAX_OUTPUT_TOKENS = 64;
const MAX_CONCURRENT_TITLE_CALLS = 3;
const CIRCUIT_BREAKER_COOLDOWN_MS = 60_000;
const CIRCUIT_BREAKER_TRANSIENT_THRESHOLD = 5;
const MAX_AUTO_REFINEMENT_TURNS = 3;
const REGENERATE_RECENT_MESSAGES = 12;

export const SESSION_TITLE_SETTINGS_ID = 'session-title';

export type SessionTitleSettingsRecord = Item & {
  id: string;
  enabled: boolean;
  updatedAt?: number;
};

export interface SessionTitleServiceDeps {
  store: Store;
  getModels: () => Models | undefined;
  onSessionChanged?: (botId: string, sessionId: string) => void;
  onGroupChanged?: (groupChatId: string, groupSessionId?: string) => void;
  getUiLocale?: () => string | undefined;
  now?: () => number;
  /** Optional test seam overriding LLM execution without mocking the full runtime. */
  generateTitleOverride?: (messages: PromptMessage[], signal: AbortSignal) => Promise<string | null>;
}

interface CircuitBreakerState {
  consecutiveTransientFailures: number;
  isolatedUntilMs: number;
}

function isDeterministicModelError(err: unknown): boolean {
  const code =
    err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code.toUpperCase()
      : '';
  if (
    code === 'NO_MODEL' ||
    code === 'MODEL_UNAVAILABLE' ||
    code === 'AUTH_REQUIRED' ||
    code === 'API_KEY_MISSING' ||
    code === 'QUOTA_EXCEEDED' ||
    code === 'PERMISSION_DENIED'
  ) {
    return true;
  }
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err ?? '').toLowerCase();
  return /api.?key|unauthoriz|forbidden|401|403|quota|insufficient_quota|not_authenticated|no model/i.test(msg);
}

function isSessionEligibleForL1Placeholder(
  session: { title: string; titleSource?: SessionTitleSource },
  entityName?: string,
): boolean {
  if (session.titleSource === 'user' || session.titleSource === 'system_sync') return false;
  if (session.titleSource === 'default') return true;
  if (session.titleSource === undefined) {
    return isDefaultSessionTitle(session.title, undefined, entityName);
  }
  return false;
}

function isSessionEligibleForL2AutoRefinement(
  session: { title: string; titleSource?: SessionTitleSource },
  entityName?: string,
): boolean {
  if (session.titleSource === 'user' || session.titleSource === 'system_sync' || session.titleSource === 'auto') {
    return false;
  }
  if (
    session.titleSource === 'default' ||
    session.titleSource === 'placeholder' ||
    session.titleSource === 'fork_default'
  ) {
    return true;
  }
  return isDefaultSessionTitle(session.title, undefined, entityName);
}

export function createSessionTitleService(deps: SessionTitleServiceDeps) {
  const nowFn = deps.now ?? (() => Date.now());
  const namingIds = new Set<string>();
  const activeControllers = new Map<string, AbortController>();
  const serialQueues = new Map<string, Promise<void>>();
  const breaker: CircuitBreakerState = { consecutiveTransientFailures: 0, isolatedUntilMs: 0 };
  let activeLlmCalls = 0;
  let disposed = false;

  function isAutoTitleEnabled(): boolean {
    const raw = deps.store.get<SessionTitleSettingsRecord>(STORE_TABLES.settings, SESSION_TITLE_SETTINGS_ID);
    return raw?.enabled !== false;
  }

  function setAutoTitleEnabled(enabled: boolean): SessionTitleSettingsRecord {
    const record: SessionTitleSettingsRecord = {
      id: SESSION_TITLE_SETTINGS_ID,
      enabled: Boolean(enabled),
      updatedAt: nowFn(),
    };
    deps.store.put(STORE_TABLES.settings, record);
    return record;
  }

  function isNaming(sessionId: string): boolean {
    return namingIds.has(sessionId);
  }

  function cancel(sessionId: string): void {
    const ctrl = activeControllers.get(sessionId);
    if (ctrl) {
      ctrl.abort();
      activeControllers.delete(sessionId);
    }
    namingIds.delete(sessionId);
  }

  function enqueue(sessionId: string, task: () => Promise<void>): Promise<void> {
    const prev = serialQueues.get(sessionId) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(async () => {
        if (disposed) return;
        try {
          await task();
        } catch {
          // Background auto-title is strictly best-effort; never leak unhandled rejections
          // if the host store closes or a provider call aborts mid-flight.
        }
      })
      .finally(() => {
        if (serialQueues.get(sessionId) === next) {
          serialQueues.delete(sessionId);
        }
      });
    serialQueues.set(sessionId, next);
    return next;
  }

  function withFastSelection(base: ModelSelection | undefined): ModelSelection | undefined {
    if (!base) return undefined;
    return { ...base, effort: 'none' };
  }

  async function runTitleLlm(params: {
    executorKind: 'bot';
    executorId: string;
    sessionId: string;
    selection: ModelSelection | undefined;
    messages: PromptMessage[];
    signal: AbortSignal;
    bypassBreaker?: boolean;
  }): Promise<string | null> {
    if (deps.generateTitleOverride) {
      const raw = await deps.generateTitleOverride(params.messages, params.signal);
      return raw ? validateGeneratedTitle(raw, AUTO_TITLE_MAX_CHARS) : null;
    }
    const models = deps.getModels();
    if (!models) return null;

    if (!params.bypassBreaker && nowFn() < breaker.isolatedUntilMs) {
      return null;
    }
    if (!params.bypassBreaker && activeLlmCalls >= MAX_CONCURRENT_TITLE_CALLS) {
      return null;
    }

    const timeoutSignal = AbortSignal.timeout(TITLE_TIMEOUT_MS);
    const combinedSignal = AbortSignal.any([params.signal, timeoutSignal]);
    const startedAt = nowFn();
    const ephemeralRunId = `session-title:${id()}`;
    let streamed = '';

    activeLlmCalls += 1;
    try {
      const execution: Execution = {
        run: {
          id: ephemeralRunId,
          request: {
            requestId: ephemeralRunId,
            trigger: 'session_title',
            executor: { kind: params.executorKind, id: params.executorId },
            target: { sessionId: params.sessionId },
            input: { text: 'Generate conversation title' },
          },
          status: 'running',
          lastSeq: 0,
          text: '',
          createdAt: startedAt,
          updatedAt: startedAt,
        },
        prepared: {
          selection: withFastSelection(params.selection),
          messages: params.messages,
          tools: [],
          sessionMode: 'new_ephemeral',
          metadata: {
            maxOutputTokens: TITLE_MAX_OUTPUT_TOKENS,
            statelessSessionTitle: true,
          },
        },
        signal: combinedSignal,
        attempt: () => `attempt:${ephemeralRunId}`,
        delta: (chunk) => {
          streamed += chunk;
        },
        phase: () => {},
        callTool: async () => {
          throw new HostError('SESSION_TITLE_TOOLS_DISABLED');
        },
        ask: async () => {
          throw new HostError('SESSION_TITLE_INTERACTION_DISABLED');
        },
      };

      const result = await models.execute(execution);
      breaker.consecutiveTransientFailures = 0;
      breaker.isolatedUntilMs = 0;
      const rawText = (result.text ?? streamed).trim();
      return validateGeneratedTitle(rawText, AUTO_TITLE_MAX_CHARS);
    } catch (err) {
      if (!params.signal.aborted) {
        if (isDeterministicModelError(err)) {
          breaker.isolatedUntilMs = nowFn() + CIRCUIT_BREAKER_COOLDOWN_MS;
        } else {
          breaker.consecutiveTransientFailures += 1;
          if (breaker.consecutiveTransientFailures >= CIRCUIT_BREAKER_TRANSIENT_THRESHOLD) {
            breaker.isolatedUntilMs = nowFn() + CIRCUIT_BREAKER_COOLDOWN_MS;
            breaker.consecutiveTransientFailures = 0;
          }
        }
      }
      return null;
    } finally {
      activeLlmCalls = Math.max(0, activeLlmCalls - 1);
    }
  }

  /**
   * Synchronously applies an L1 sanitized placeholder title inside the send transaction
   * when a pre-created or lazy BOT session is still on its default title.
   */
  function applyFirstMessagePlaceholderForBot(
    session: Session,
    input: PlaceholderTitleInput,
    options?: { forceReset?: boolean },
  ): Session {
    if (session.purpose === 'schedule' || session.purpose === 'call') return session;
    if (session.purpose === 'channel' && !session.purposeRef?.includes(':thread:')) return session;
    const bot = deps.store.get<Bot>(STORE_TABLES.bots, session.botId);
    const eligible = options?.forceReset
      ? session.titleSource !== 'user' && session.titleSource !== 'system_sync'
      : isSessionEligibleForL1Placeholder(session, bot?.name);
    if (!eligible) return session;

    const derived = derivePlaceholderTitle({ ...input, fallback: DEFAULT_SESSION_TITLE });
    if (!derived.title || derived.title === DEFAULT_SESSION_TITLE) return session;

    const updated = deps.store.put<Session>(STORE_TABLES.bot_sessions, {
      ...session,
      title: derived.title,
      titleSource: 'placeholder',
      version: session.version + 1,
      updatedAt: nowFn(),
    });
    return updated;
  }

  /**
   * Synchronously applies an L1 sanitized placeholder title inside the group send transaction
   * when a pre-created or lazy Group session is still on its default/group-name title.
   */
  function applyFirstMessagePlaceholderForGroup(
    session: GroupSession,
    groupChat: GroupChat,
    input: PlaceholderTitleInput,
  ): GroupSession {
    if (!isSessionEligibleForL1Placeholder(session, groupChat.name)) return session;
    const derived = derivePlaceholderTitle({
      ...input,
      stripLeadingMentions: true,
      fallback: '',
    });
    if (!derived.title) return session;

    return deps.store.put<GroupSession>(GROUP_SESSIONS_TABLE, {
      ...session,
      title: derived.title,
      titleSource: 'placeholder',
      version: session.version + 1,
      updatedAt: nowFn(),
    });
  }

  function hasSubstantiveConversationTurn(
    userMessages: readonly { text: string; attachments?: ReadonlyArray<{ name?: string }> }[],
    assistantMessages: readonly { text: string }[],
  ): { substantive: boolean; primaryUserText: string; primaryAssistantText: string; attachmentNames: string[] } {
    const attachmentNames: string[] = [];
    for (const msg of userMessages.slice(0, 3)) {
      for (const att of msg.attachments ?? []) {
        if (att.name) attachmentNames.push(att.name);
      }
    }
    const substantiveUser = userMessages.find((m) => !isLowSignalGreeting(m.text));
    const latestUser = userMessages.at(-1);
    const latestAssistant = assistantMessages.at(-1);

    const primaryUserText = substantiveUser?.text ?? latestUser?.text ?? '';
    const primaryAssistantText = latestAssistant?.text ?? '';

    if (substantiveUser) {
      return { substantive: true, primaryUserText, primaryAssistantText, attachmentNames };
    }
    // Pure attachment/image turn becomes substantive once the assistant produces a rich reply.
    if (attachmentNames.length > 0 && primaryAssistantText.trim().length >= 24) {
      return { substantive: true, primaryUserText, primaryAssistantText, attachmentNames };
    }
    // Defer short greeting on turn 1; if by turn 3+ there's still a substantial assistant reply, finalize.
    if (userMessages.length >= MAX_AUTO_REFINEMENT_TURNS && primaryAssistantText.trim().length >= 30) {
      return { substantive: true, primaryUserText, primaryAssistantText, attachmentNames };
    }
    return { substantive: false, primaryUserText, primaryAssistantText, attachmentNames };
  }

  /**
   * Schedules non-blocking L2 AI title refinement for a BOT session after an assistant turn settles.
   */
  function scheduleBotTitleRefinement(
    botId: string,
    sessionId: string,
    options?: { titlePrefix?: string; ignoreTurnLimit?: boolean },
  ): Promise<void> {
    if (disposed) return Promise.resolve();
    try {
      if (!isAutoTitleEnabled()) return Promise.resolve();
    } catch {
      return Promise.resolve();
    }
    return enqueue(sessionId, async () => {
      const session = deps.store.get<Session>(STORE_TABLES.bot_sessions, sessionId);
      if (!session || session.botId !== botId || session.archived) return;
      if (session.purpose === 'schedule' || session.purpose === 'call') return;
      if (session.purpose === 'channel' && !options?.titlePrefix) return;

      const bot = deps.store.get<Bot>(STORE_TABLES.bots, botId);
      if (!bot || bot.archived) return;
      if (!isSessionEligibleForL2AutoRefinement(session, bot.name)) return;

      const allMsgs = queryAllSessionMessages<Message>(deps.store, botId, sessionId).filter(
        (m) => !m.deleted && m.kind !== 'compaction' && (m.role === 'user' || m.role === 'assistant'),
      );
      const userMsgs = allMsgs.filter((m) => m.role === 'user');
      const assistantMsgs = allMsgs.filter((m) => m.role === 'assistant' && m.text.trim().length > 0);
      if (userMsgs.length === 0 || assistantMsgs.length === 0) return;

      // For forked sessions, only refine once the user has sent a brand-new message after fork.
      let evalUserMsgs = userMsgs;
      let evalAssistantMsgs = assistantMsgs;
      if (session.titleSource === 'fork_default') {
        const lastUser = userMsgs.at(-1);
        const lastAssistant = assistantMsgs.at(-1);
        if (!lastUser || !lastAssistant || lastUser.createdAt < session.createdAt) return;
        evalUserMsgs = [lastUser];
        evalAssistantMsgs = [lastAssistant];
      } else if (!options?.ignoreTurnLimit && userMsgs.length > MAX_AUTO_REFINEMENT_TURNS) {
        return;
      }

      const check = hasSubstantiveConversationTurn(evalUserMsgs, evalAssistantMsgs);
      if (!check.substantive) return;

      const expectedTitle = session.title;
      const expectedSource = session.titleSource;
      const controller = new AbortController();
      activeControllers.set(sessionId, controller);
      namingIds.add(sessionId);
      deps.onSessionChanged?.(botId, sessionId);

      try {
        const messages = buildAutoTitleMessages({
          userText: check.primaryUserText,
          assistantText: check.primaryAssistantText,
          attachmentNames: check.attachmentNames,
          projectFiles: session.referencedRelPaths,
          uiLocale: deps.getUiLocale?.(),
          entityKind: 'bot',
        });
        const fallbackSel = session.modelOverride ?? bot.selection ?? savedDefaultSelection(deps.store, 'bot');
        const generated = await runTitleLlm({
          executorKind: 'bot',
          executorId: botId,
          sessionId,
          selection: fallbackSel,
          messages,
          signal: controller.signal,
        });
        if (!generated || controller.signal.aborted || disposed) return;

        const finalTitle = options?.titlePrefix
          ? formatPrefixedSessionTitle(options.titlePrefix, generated, 48)
          : generated;

        // Atomic CAS write: never overwrite if user manually renamed or title mutated mid-flight.
        let persisted = false;
        deps.store.transaction(() => {
          const fresh = deps.store.get<Session>(STORE_TABLES.bot_sessions, sessionId);
          if (!fresh || fresh.botId !== botId || fresh.archived) return;
          if (fresh.titleSource === 'user' || fresh.titleSource === 'system_sync') return;
          if (fresh.title !== expectedTitle || fresh.titleSource !== expectedSource) return;
          deps.store.put<Session>(STORE_TABLES.bot_sessions, {
            ...fresh,
            title: finalTitle,
            titleSource: 'auto',
            version: fresh.version + 1,
            updatedAt: nowFn(),
          });
          persisted = true;
        });
        if (persisted) {
          deps.onSessionChanged?.(botId, sessionId);
        }
      } finally {
        if (activeControllers.get(sessionId) === controller) {
          activeControllers.delete(sessionId);
        }
        namingIds.delete(sessionId);
        deps.onSessionChanged?.(botId, sessionId);
      }
    });
  }

  /**
   * Schedules non-blocking L2 AI title refinement for a Multi-BOT Group session
   * after the first substantive BOT reply settles.
   */
  function scheduleGroupTitleRefinement(
    groupChatId: string,
    groupSessionId: string,
    options?: { titlePrefix?: string },
  ): Promise<void> {
    if (disposed) return Promise.resolve();
    try {
      if (!isAutoTitleEnabled()) return Promise.resolve();
    } catch {
      return Promise.resolve();
    }
    return enqueue(groupSessionId, async () => {
      const session = deps.store.get<GroupSession>(GROUP_SESSIONS_TABLE, groupSessionId);
      if (!session || session.groupChatId !== groupChatId || session.archived) return;
      const gc = deps.store.get<GroupChat>(GROUP_CHATS_TABLE, groupChatId);
      if (!gc || gc.archived) return;
      if (!isSessionEligibleForL2AutoRefinement(session, gc.name)) return;

      const allMsgs = deps.store
        .list<GroupMessage>(GROUP_MESSAGES_TABLE)
        .filter((m) => m.groupChatId === groupChatId && m.groupSessionId === groupSessionId && !m.hiddenNoReply)
        .sort((a, b) => a.seq - b.seq);
      const userMsgs = allMsgs.filter((m) => m.sender.kind === 'user');
      const botMsgs = allMsgs.filter((m) => m.sender.kind === 'bot' && m.text.trim().length > 0);
      if (userMsgs.length === 0 || botMsgs.length === 0) return;
      if (userMsgs.length > MAX_AUTO_REFINEMENT_TURNS) return;

      const check = hasSubstantiveConversationTurn(userMsgs, botMsgs);
      if (!check.substantive) return;

      const leadBot =
        deps.store.get<Bot>(STORE_TABLES.bots, gc.leadBotId) ??
        gc.memberBotIds.map((bid) => deps.store.get<Bot>(STORE_TABLES.bots, bid)).find((b) => b && !b.archived);
      if (!leadBot || leadBot.archived) return;

      const expectedTitle = session.title;
      const expectedSource = session.titleSource;
      const controller = new AbortController();
      activeControllers.set(groupSessionId, controller);
      namingIds.add(groupSessionId);
      deps.onGroupChanged?.(groupChatId, groupSessionId);

      try {
        const messages = buildAutoTitleMessages({
          userText: check.primaryUserText,
          assistantText: check.primaryAssistantText,
          attachmentNames: check.attachmentNames,
          projectFiles: session.referencedRelPaths,
          uiLocale: deps.getUiLocale?.(),
          entityKind: 'group',
        });
        const fallbackSel = leadBot.selection ?? savedDefaultSelection(deps.store, 'bot');
        const generated = await runTitleLlm({
          executorKind: 'bot',
          executorId: leadBot.id,
          sessionId: groupSessionId,
          selection: fallbackSel,
          messages,
          signal: controller.signal,
        });
        if (!generated || controller.signal.aborted || disposed) return;

        const finalTitle = options?.titlePrefix
          ? formatPrefixedSessionTitle(options.titlePrefix, generated, 48)
          : generated;

        let persisted = false;
        deps.store.transaction(() => {
          const fresh = deps.store.get<GroupSession>(GROUP_SESSIONS_TABLE, groupSessionId);
          if (!fresh || fresh.groupChatId !== groupChatId || fresh.archived) return;
          if (fresh.titleSource === 'user' || fresh.titleSource === 'system_sync') return;
          if (fresh.title !== expectedTitle || fresh.titleSource !== expectedSource) return;
          deps.store.put<GroupSession>(GROUP_SESSIONS_TABLE, {
            ...fresh,
            title: finalTitle,
            titleSource: 'auto',
            version: fresh.version + 1,
            updatedAt: nowFn(),
          });
          persisted = true;
        });
        if (persisted) {
          deps.onGroupChanged?.(groupChatId, groupSessionId);
        }
      } finally {
        if (activeControllers.get(groupSessionId) === controller) {
          activeControllers.delete(groupSessionId);
        }
        namingIds.delete(groupSessionId);
        deps.onGroupChanged?.(groupChatId, groupSessionId);
      }
    });
  }

  /**
   * On-demand AI title regeneration for a BOT session (explicit user action).
   */
  async function regenerateBotSessionTitle(botId: string, sessionId: string): Promise<Session> {
    const session = deps.store.get<Session>(STORE_TABLES.bot_sessions, sessionId);
    if (!session || session.botId !== botId) throw new HostError('CONVERSATION_NOT_FOUND', { id: sessionId });
    if (session.archived) throw new HostError('CONVERSATION_ARCHIVED', { id: sessionId });
    const bot = deps.store.get<Bot>(STORE_TABLES.bots, botId);
    if (!bot || bot.archived) throw new HostError('BOT_NOT_FOUND', { id: botId });

    const allMsgs = queryAllSessionMessages<Message>(deps.store, botId, sessionId).filter(
      (m) => !m.deleted && m.kind !== 'compaction' && (m.role === 'user' || m.role === 'assistant') && m.text.trim(),
    );
    if (allMsgs.length === 0) {
      throw new HostError('SESSION_TITLE_EMPTY_CONVERSATION');
    }

    const openingUser = allMsgs.find((m) => m.role === 'user');
    const recent = allMsgs.slice(-REGENERATE_RECENT_MESSAGES);
    const includeOpening = Boolean(openingUser && !recent.some((m) => m.id === openingUser.id));

    cancel(sessionId);
    const controller = new AbortController();
    activeControllers.set(sessionId, controller);
    namingIds.add(sessionId);
    deps.onSessionChanged?.(botId, sessionId);

    try {
      const promptMsgs = buildRegenerateTitleMessages({
        openingUserText: includeOpening ? openingUser?.text : undefined,
        recentTurns: recent.map((m) => ({ role: m.role === 'user' ? 'user' : 'assistant', text: m.text })),
        projectFiles: session.referencedRelPaths,
        uiLocale: deps.getUiLocale?.(),
      });
      const fallbackSel = session.modelOverride ?? bot.selection ?? savedDefaultSelection(deps.store, 'bot');
      const generated = await runTitleLlm({
        executorKind: 'bot',
        executorId: botId,
        sessionId,
        selection: fallbackSel,
        messages: promptMsgs,
        signal: controller.signal,
        bypassBreaker: true,
      });
      if (!generated) {
        throw new HostError('SESSION_TITLE_GENERATION_FAILED');
      }

      const updated = deps.store.transaction(() => {
        const fresh = deps.store.get<Session>(STORE_TABLES.bot_sessions, sessionId);
        if (!fresh || fresh.botId !== botId) throw new HostError('CONVERSATION_NOT_FOUND', { id: sessionId });
        return deps.store.put<Session>(STORE_TABLES.bot_sessions, {
          ...fresh,
          title: generated,
          titleSource: 'auto',
          version: fresh.version + 1,
          updatedAt: nowFn(),
        });
      });
      deps.onSessionChanged?.(botId, sessionId);
      return updated;
    } finally {
      if (activeControllers.get(sessionId) === controller) {
        activeControllers.delete(sessionId);
      }
      namingIds.delete(sessionId);
      deps.onSessionChanged?.(botId, sessionId);
    }
  }

  /**
   * On-demand AI title regeneration for a Group Chat session (explicit user action).
   */
  async function regenerateGroupSessionTitle(groupChatId: string, groupSessionId: string): Promise<GroupSession> {
    const session = deps.store.get<GroupSession>(GROUP_SESSIONS_TABLE, groupSessionId);
    if (!session || session.groupChatId !== groupChatId) {
      throw new HostError('CONVERSATION_NOT_FOUND', { id: groupSessionId });
    }
    if (session.archived) throw new HostError('CONVERSATION_ARCHIVED', { id: groupSessionId });
    const gc = deps.store.get<GroupChat>(GROUP_CHATS_TABLE, groupChatId);
    if (!gc || gc.archived) throw new HostError('GROUP_CHAT_NOT_FOUND', { id: groupChatId });
    const leadBot =
      deps.store.get<Bot>(STORE_TABLES.bots, gc.leadBotId) ??
      gc.memberBotIds.map((bid) => deps.store.get<Bot>(STORE_TABLES.bots, bid)).find((b) => b && !b.archived);
    if (!leadBot || leadBot.archived) throw new HostError('BOT_NOT_FOUND');

    const allMsgs = deps.store
      .list<GroupMessage>(GROUP_MESSAGES_TABLE)
      .filter(
        (m) =>
          m.groupChatId === groupChatId &&
          m.groupSessionId === groupSessionId &&
          !m.hiddenNoReply &&
          (m.sender.kind === 'user' || m.sender.kind === 'bot') &&
          m.text.trim(),
      )
      .sort((a, b) => a.seq - b.seq);
    if (allMsgs.length === 0) {
      throw new HostError('SESSION_TITLE_EMPTY_CONVERSATION');
    }

    const openingUser = allMsgs.find((m) => m.sender.kind === 'user');
    const recent = allMsgs.slice(-REGENERATE_RECENT_MESSAGES);
    const includeOpening = Boolean(openingUser && !recent.some((m) => m.id === openingUser.id));

    cancel(groupSessionId);
    const controller = new AbortController();
    activeControllers.set(groupSessionId, controller);
    namingIds.add(groupSessionId);
    deps.onGroupChanged?.(groupChatId, groupSessionId);

    try {
      const promptMsgs = buildRegenerateTitleMessages({
        openingUserText: includeOpening ? openingUser?.text : undefined,
        recentTurns: recent.map((m) => ({
          role: m.sender.kind === 'user' ? 'user' : 'assistant',
          text: m.text,
        })),
        projectFiles: session.referencedRelPaths,
        uiLocale: deps.getUiLocale?.(),
      });
      const fallbackSel = leadBot.selection ?? savedDefaultSelection(deps.store, 'bot');
      const generated = await runTitleLlm({
        executorKind: 'bot',
        executorId: leadBot.id,
        sessionId: groupSessionId,
        selection: fallbackSel,
        messages: promptMsgs,
        signal: controller.signal,
        bypassBreaker: true,
      });
      if (!generated) {
        throw new HostError('SESSION_TITLE_GENERATION_FAILED');
      }

      const updated = deps.store.transaction(() => {
        const fresh = deps.store.get<GroupSession>(GROUP_SESSIONS_TABLE, groupSessionId);
        if (!fresh || fresh.groupChatId !== groupChatId) {
          throw new HostError('CONVERSATION_NOT_FOUND', { id: groupSessionId });
        }
        return deps.store.put<GroupSession>(GROUP_SESSIONS_TABLE, {
          ...fresh,
          title: generated,
          titleSource: 'auto',
          version: fresh.version + 1,
          updatedAt: nowFn(),
        });
      });
      deps.onGroupChanged?.(groupChatId, groupSessionId);
      return updated;
    } finally {
      if (activeControllers.get(groupSessionId) === controller) {
        activeControllers.delete(groupSessionId);
      }
      namingIds.delete(groupSessionId);
      deps.onGroupChanged?.(groupChatId, groupSessionId);
    }
  }

  /**
   * Synchronizes schedule-owned sessions when the user renames a schedule rule,
   * strictly preserving sessions whose title was manually renamed (`titleSource === 'user'`).
   */
  function syncScheduleRenamedSessions(scheduleId: string, nextTitle: string): void {
    const clean = nextTitle.trim().slice(0, 120);
    if (!scheduleId || !clean) return;
    const rows = deps.store
      .list<Session>(STORE_TABLES.bot_sessions)
      .filter((s) => !s.archived && s.purpose === 'schedule' && s.purposeRef === scheduleId);
    for (const row of rows) {
      if (row.titleSource === 'user') continue;
      if (row.title === clean && row.titleSource === 'system_sync') continue;
      deps.store.put<Session>(STORE_TABLES.bot_sessions, {
        ...row,
        title: clean,
        titleSource: 'system_sync',
        version: row.version + 1,
        updatedAt: nowFn(),
      });
      deps.onSessionChanged?.(row.botId, row.id);
    }
  }

  function dispose(): void {
    disposed = true;
    for (const ctrl of activeControllers.values()) ctrl.abort();
    activeControllers.clear();
    namingIds.clear();
  }

  return {
    isAutoTitleEnabled,
    setAutoTitleEnabled,
    isNaming,
    cancel,
    applyFirstMessagePlaceholderForBot,
    applyFirstMessagePlaceholderForGroup,
    scheduleBotTitleRefinement,
    scheduleGroupTitleRefinement,
    regenerateBotSessionTitle,
    regenerateGroupSessionTitle,
    syncScheduleRenamedSessions,
    dispose,
  };
}

export type SessionTitleService = ReturnType<typeof createSessionTitleService>;
