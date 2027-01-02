import { STORE_TABLES } from '../../../shared/store-tables';
import {
  HostError,
  isSupersededSteerRun,
  type Data,
  type ModelSelection,
  type Run,
  type Store,
} from '../../../shared/host';
import { selectionsEqual } from '../../../shared/model-selection';
import { savedDefaultSelection } from '../../models/handoff-policy';
import { readSubagentRoleSlot } from '../../models/role-routing';
import { defaultSelection } from '../../models/settings';
import { canAccessSession, createRemoteAclStore, getBotGrantMode, OWNER_PRINCIPAL_ID } from '../../remote/acl';
import { queryRunsForBot } from '../../storage/indexed-queries';
import { queryRunMetaForSession } from '../../storage/run-meta';
import { selection as parseSelectionInput, text } from '../common';
import {
  sanitizeSessionReadFieldsForPrincipal,
  withSessionMarkedUnread,
  withSessionReadCursor,
} from '../entity-list-enrichment';
import { isInternalProactiveReflectionRun, type Bot, type Session } from './types';

export { selectionsEqual };

/**
 * Returns true when the user explicitly cleared a conversation's temporary model override
 * since the last assistant turn, signaling an intentional return to the default model/route
 * even when that default resolves via automatic fallback with no saved explicit selection.
 */
export function isReturnedToDefaultAfterOverride(session: Session): boolean {
  return (
    typeof session.modelOverrideUpdatedAt === 'number' &&
    !session.modelOverride &&
    session.modelOverrideUpdatedAt >= (session.lastAssistantMessageAt ?? 0)
  );
}

/**
 * Determines whether an interactive BOT run represents an intentional user model/route selection
 * (including explicitly clearing a temporary session override back to the automatic default).
 */
export function shouldMarkExplicitModelSwitch(params: {
  readonly run: Run;
  readonly isOwnerInteractive1on1: boolean;
  readonly explicitSelection: ModelSelection | undefined;
  readonly session: Session;
}): boolean {
  return (
    params.run.request.trigger === 'bot_message' &&
    params.isOwnerInteractive1on1 &&
    (params.explicitSelection?.kind === 'direct' || isReturnedToDefaultAfterOverride(params.session))
  );
}

/**
 * Returns whether a BOT run should honor `session.modelOverride`.
 * Interactive conversation turns (user messages, wait wakeups, and same-session delegation wakeups)
 * follow the conversation's temporary override, whereas schedules, proactive checks, cross-BOT
 * `object_call` delegations, follow-ups, and memory reflections strictly ignore it.
 */
export function isInteractiveSessionOverrideRun(run: Run): boolean {
  return run.request.trigger === 'bot_message';
}

/**
 * Resolves the BOT's effective default model selection (excluding any session override):
 *   bot.selection -> workspace bot-default -> workspace default -> automatic fallback.
 */
export function resolveBotDefaultSelection(store: Store, bot: Bot): ModelSelection | undefined {
  return bot.selection ?? defaultSelection(store, 'bot');
}

/**
 * Normalizes a requested session model override:
 * - `null` / `undefined` clears the override (`undefined`).
 * - A selection structurally identical to the BOT's current effective default also normalizes to
 *   `undefined` so the session returns cleanly to "following default".
 */
export function normalizeSessionModelOverride(
  store: Store,
  bot: Bot,
  requested: ModelSelection | null | undefined,
): ModelSelection | undefined {
  if (!requested) return undefined;
  const effectiveDefault = resolveBotDefaultSelection(store, bot);
  if (effectiveDefault && selectionsEqual(requested, effectiveDefault)) {
    return undefined;
  }
  return requested;
}

export interface EffectiveBotSessionSelection {
  /** Explicit selection before falling back to saved workspace defaults (mirrors `run-lifecycle` `activeSelection`). */
  readonly activeSelection?: ModelSelection;
  /** Resolved explicit selection including subagent slot and saved workspace default. */
  readonly explicitSelection?: ModelSelection;
  /** Source tier that determined the selection. */
  readonly source: 'run' | 'session' | 'subagent' | 'bot' | 'default' | 'unset';
  /** True when the session's temporary `modelOverride` is the active source for this run. */
  readonly usedSessionOverride: boolean;
}

/**
 * Single source of truth for resolving the effective model selection of a BOT run or session:
 * - Interactive runs: `run.request.modelOverride > session.modelOverride > bot.selection > workspace default`.
 * - Non-interactive runs (schedules, proactive, `object_call`, follow-up, memory): strictly ignore `session.modelOverride`.
 */
export function resolveEffectiveBotSessionSelection(params: {
  readonly store: Store;
  readonly bot: Bot;
  readonly session?: Session;
  readonly run?: Run;
}): EffectiveBotSessionSelection {
  const { store, bot, session, run } = params;
  const runOverride = run?.request.modelOverride;
  if (runOverride) {
    return {
      activeSelection: runOverride,
      explicitSelection: runOverride,
      source: 'run',
      usedSessionOverride: false,
    };
  }
  const isObjectCall = run?.request.trigger === 'object_call';
  if (isObjectCall) {
    const subagentSelection = readSubagentRoleSlot(store).selection;
    if (subagentSelection) {
      return {
        activeSelection: bot.selection,
        explicitSelection: subagentSelection,
        source: 'subagent',
        usedSessionOverride: false,
      };
    }
  }
  const allowSessionOverride = !run || isInteractiveSessionOverrideRun(run);
  if (allowSessionOverride && session?.modelOverride) {
    return {
      activeSelection: session.modelOverride,
      explicitSelection: session.modelOverride,
      source: 'session',
      usedSessionOverride: true,
    };
  }
  if (bot.selection) {
    return {
      activeSelection: bot.selection,
      explicitSelection: bot.selection,
      source: 'bot',
      usedSessionOverride: false,
    };
  }
  const workspaceSaved = savedDefaultSelection(store, 'bot');
  if (workspaceSaved) {
    return {
      activeSelection: undefined,
      explicitSelection: workspaceSaved,
      source: 'default',
      usedSessionOverride: false,
    };
  }
  return {
    activeSelection: undefined,
    explicitSelection: undefined,
    source: 'unset',
    usedSessionOverride: false,
  };
}

export interface SessionModelOverrideDeps {
  readonly store: Store;
  readonly getActiveBot: (botId: string) => Bot;
  readonly getSession: (botId: string, sessionId: string, requireActive?: boolean) => Session;
  readonly invalidateSessionWarmPrefix: (sessionId: string) => void;
  readonly abortSessionPreCompaction?: (sessionId: string) => void;
  readonly onSessionChanged?: (botId: string, sessionId: string) => void;
  readonly now?: () => number;
}

/**
 * Persists or clears a conversation-scoped temporary model override without mutating
 * the BOT record, bumping `bot.version`, or invalidating sibling sessions' warm prefixes.
 */
export function applySessionModelOverride(deps: SessionModelOverrideDeps, input: Data): Session {
  const botId = text(input.botId, 'botId', 200);
  const sessionId = text(input.sessionId, 'sessionId', 200);
  const hasSelection = Object.hasOwn(input, 'selection');
  const hasModelOverride = Object.hasOwn(input, 'modelOverride');
  if (!hasSelection && !hasModelOverride) {
    throw new HostError('INVALID_FIELD', { field: 'selection', reason: 'Expected selection or null.' });
  }
  const rawSelection = hasSelection ? input.selection : input.modelOverride;
  const parsedSelection =
    rawSelection === null || rawSelection === undefined ? undefined : parseSelectionInput(rawSelection);
  const now = deps.now?.() ?? Date.now();

  let changed = false;
  const saved = deps.store.transaction(() => {
    const bot = deps.getActiveBot(botId);
    const session = deps.getSession(botId, sessionId, true);
    const normalized = normalizeSessionModelOverride(deps.store, bot, parsedSelection);
    if (selectionsEqual(session.modelOverride, normalized)) {
      return session;
    }
    changed = true;
    const next: Session = {
      ...session,
      version: session.version + 1,
      updatedAt: now,
      modelOverrideUpdatedAt: now,
    };
    if (normalized) {
      next.modelOverride = normalized;
    } else {
      delete next.modelOverride;
    }
    return deps.store.put<Session>(STORE_TABLES.bot_sessions, next);
  });

  if (changed) {
    deps.invalidateSessionWarmPrefix(saved.id);
    deps.abortSessionPreCompaction?.(saved.id);
    deps.onSessionChanged?.(saved.botId, saved.id);
  }
  return saved;
}

export function applySessionPinned(
  deps: Pick<SessionModelOverrideDeps, 'store' | 'getSession' | 'now'>,
  input: Data,
): Session {
  return deps.store.transaction(() => {
    if (typeof input.pinned !== 'boolean') {
      throw new HostError('INVALID_FIELD', { field: 'pinned', reason: 'Expected boolean.' });
    }
    const session = deps.getSession(text(input.botId, 'botId', 200), text(input.sessionId, 'sessionId', 200));
    return deps.store.put<Session>(STORE_TABLES.bot_sessions, {
      ...session,
      pinned: input.pinned,
      version: session.version + 1,
      updatedAt: deps.now?.() ?? Date.now(),
    });
  });
}

export function applySessionPlanMode(
  deps: Pick<SessionModelOverrideDeps, 'store' | 'getActiveBot' | 'getSession' | 'now'>,
  input: Data,
): Session {
  return deps.store.transaction(() => {
    if (typeof input.enabled !== 'boolean') {
      throw new HostError('INVALID_FIELD', { field: 'enabled', reason: 'Expected boolean.' });
    }
    const botId = text(input.botId, 'botId', 200);
    deps.getActiveBot(botId);
    const session = deps.getSession(botId, text(input.sessionId, 'sessionId', 200), true);
    return deps.store.put<Session>(STORE_TABLES.bot_sessions, {
      ...session,
      planMode: input.enabled,
      version: session.version + 1,
      updatedAt: deps.now?.() ?? Date.now(),
    });
  });
}

function resolveLatestBotSessionErrorAt(store: Store, botId: string, sessionId: string): number {
  const fastSessionRuns = queryRunMetaForSession(store, sessionId, { botId });
  const candidates =
    fastSessionRuns ?? queryRunsForBot(store, botId).filter((r) => r.request.target.sessionId === sessionId);
  const sRuns = candidates.filter((r) => !isInternalProactiveReflectionRun(r) && !isSupersededSteerRun(r));
  if (sRuns.length === 0) return 0;
  sRuns.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
  const latestRun = sRuns[0];
  if (!latestRun || (latestRun.status !== 'failed' && latestRun.status !== 'interrupted')) return 0;
  return latestRun.endedAt ?? latestRun.createdAt ?? 0;
}

export function applySessionMarkRead(
  deps: Pick<SessionModelOverrideDeps, 'store' | 'getSession'>,
  input: Data,
): Session {
  return deps.store.transaction(() => {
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
    const session = deps.getSession(botId, sessionId);
    const latestErrorAt = resolveLatestBotSessionErrorAt(deps.store, botId, sessionId);
    const watermarkFloor = Math.max(session.lastAssistantMessageAt ?? 0, latestErrorAt) || undefined;
    const updated = deps.store.put<Session>(
      STORE_TABLES.bot_sessions,
      withSessionReadCursor(session, callerPrincipalId, watermarkFloor),
    );
    return sanitizeSessionReadFieldsForPrincipal(updated, callerPrincipalId);
  });
}

export function applySessionMarkUnread(
  deps: Pick<SessionModelOverrideDeps, 'store' | 'getSession'>,
  input: Data,
): (Session & { latestActivityAt?: number }) | undefined {
  return deps.store.transaction(() => {
    const botId = text(input.botId, 'botId', 200);
    const explicitSessionId =
      typeof input.sessionId === 'string' && input.sessionId.trim() ? input.sessionId.trim() : undefined;
    const origin =
      input.origin && typeof input.origin === 'object' && !Array.isArray(input.origin)
        ? (input.origin as Data)
        : undefined;
    const callerPrincipalId =
      typeof origin?.principalId === 'string' && origin.principalId.trim()
        ? origin.principalId.trim()
        : OWNER_PRINCIPAL_ID;
    const nonOwnerPolicy =
      callerPrincipalId !== OWNER_PRINCIPAL_ID
        ? createRemoteAclStore(deps.store).resolvePolicy(callerPrincipalId)
        : null;
    const botMode = nonOwnerPolicy ? getBotGrantMode(nonOwnerPolicy, botId) : null;
    const session = explicitSessionId
      ? deps.getSession(botId, explicitSessionId)
      : deps.store
          .list<Session>(STORE_TABLES.bot_sessions)
          .filter(
            (s) =>
              s.botId === botId &&
              !s.archived &&
              s.purpose === 'chat' &&
              Boolean(s.lastAssistantMessageAt) &&
              (!nonOwnerPolicy ||
                (botMode !== null && canAccessSession(nonOwnerPolicy, botMode, s, { store: deps.store, botId }))),
          )
          .sort((a, b) => (b.lastAssistantMessageAt ?? 0) - (a.lastAssistantMessageAt ?? 0))[0];
    if (!session) return undefined;
    if (
      nonOwnerPolicy &&
      botMode !== null &&
      !canAccessSession(nonOwnerPolicy, botMode, session, { store: deps.store, botId })
    ) {
      return undefined;
    }
    const latestErrorAt = resolveLatestBotSessionErrorAt(deps.store, botId, session.id);
    const latestActivityAt = Math.max(session.lastAssistantMessageAt ?? 0, latestErrorAt);
    const updated = deps.store.put<Session>(
      STORE_TABLES.bot_sessions,
      withSessionMarkedUnread(session, callerPrincipalId, session.lastAssistantMessageAt),
    );
    const sanitized = sanitizeSessionReadFieldsForPrincipal(updated, callerPrincipalId);
    return latestActivityAt > 0 ? { ...sanitized, latestActivityAt } : sanitized;
  });
}
