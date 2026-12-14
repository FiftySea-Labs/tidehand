import { STORE_TABLES } from '../../../shared/store-tables';
import { HostError, type Data, type ModelSelection, type Run, type Store } from '../../../shared/host';
import { savedDefaultSelection } from '../../models/handoff-policy';
import { readSubagentRoleSlot } from '../../models/role-routing';
import { defaultSelection } from '../../models/settings';
import { selection as parseSelectionInput, text } from '../common';
import type { Bot, Session } from './types';

/**
 * Compares two ModelSelection objects structurally (ignoring undefined optional flags).
 */
export function selectionsEqual(a: ModelSelection | undefined, b: ModelSelection | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (a.kind !== b.kind) return false;
  if ((a.effort ?? '') !== (b.effort ?? '')) return false;
  if ((a.fast === true) !== (b.fast === true)) return false;
  if (a.kind === 'direct' && b.kind === 'direct') {
    return a.connectionId === b.connectionId && a.modelId === b.modelId;
  }
  if (a.kind === 'providerRoute' && b.kind === 'providerRoute') {
    return a.routeId === b.routeId && a.modelKey === b.modelKey;
  }
  if (a.kind === 'modelRoute' && b.kind === 'modelRoute') {
    return a.routeId === b.routeId;
  }
  return false;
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
