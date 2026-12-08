import type { MobileConversationItem } from '../bots/botChatStore';
import type { MobileScheduleSummary } from '../flows/flowStore';

export type ScheduleDeliveryMode = 'conversation' | 'background';

export interface VisibleDeliverySessionOption {
  id: string;
  title?: string;
  /**
   * - `active`: active chat conversation returned for this BOT
   * - `archived_or_other`: bound session matched in non-chat/archived list
   * - `pending`: bound session preserved while session list is still loading or errored
   * - `unavailable`: bound session confirmed missing after session list finished loading
   */
  kind: 'active' | 'archived_or_other' | 'pending' | 'unavailable';
}

/**
 * Merges prop-supplied cached conversations with on-demand fetched conversations for a BOT.
 * Fetched items take precedence when both contain the same session ID so fresh titles win.
 */
export function mergeBotConversations(
  propSessions: readonly MobileConversationItem[] | undefined,
  fetchedSessions: readonly MobileConversationItem[] | undefined,
  botId: string,
): MobileConversationItem[] {
  if (!botId) return [];
  const merged = new Map<string, MobileConversationItem>();
  if (propSessions) {
    for (const item of propSessions) {
      if (item.botId === botId) merged.set(item.id, item);
    }
  }
  if (fetchedSessions) {
    for (const item of fetchedSessions) {
      if (item.botId === botId || !item.botId) {
        merged.set(item.id, item.botId ? item : { ...item, botId });
      }
    }
  }
  return Array.from(merged.values());
}

/**
 * Filters a BOT's conversations to active user-facing chat threads eligible as schedule targets.
 */
export function filterActiveBotChatSessions(
  sessions: readonly MobileConversationItem[],
  botId: string,
): MobileConversationItem[] {
  if (!botId) return [];
  return sessions.filter((s) => s.botId === botId && !s.archived && (!s.purpose || s.purpose === 'chat'));
}

/**
 * Builds the visible conversation picker chips for a BOT schedule, ensuring the currently
 * selected or previously bound session is never truncated out or silently dropped.
 */
export function buildVisibleDeliverySessions(params: {
  activeChatSessions: readonly MobileConversationItem[];
  allTargetSessions: readonly MobileConversationItem[];
  selectedSessionId: string;
  isLoading: boolean;
  hasError: boolean;
  maxVisible?: number;
}): VisibleDeliverySessionOption[] {
  const { activeChatSessions, allTargetSessions, selectedSessionId, isLoading, hasError, maxVisible = 12 } = params;
  const trimmedSelected = selectedSessionId.trim();

  const slice = activeChatSessions.slice(0, maxVisible);
  const options: VisibleDeliverySessionOption[] = slice.map((sess) => ({
    id: sess.id,
    title: sess.title,
    kind: 'active',
  }));

  if (!trimmedSelected || options.some((opt) => opt.id === trimmedSelected)) {
    return options;
  }

  const matchedActive = activeChatSessions.find((sess) => sess.id === trimmedSelected);
  if (matchedActive) {
    // Keep the selected active session pinned at the front so it stays visible beyond maxVisible.
    return [{ id: matchedActive.id, title: matchedActive.title, kind: 'active' }, ...options.slice(0, maxVisible - 1)];
  }

  const matchedAny = allTargetSessions.find((sess) => sess.id === trimmedSelected);
  if (matchedAny) {
    return [{ id: matchedAny.id, title: matchedAny.title, kind: 'archived_or_other' }, ...options];
  }

  return [
    {
      id: trimmedSelected,
      kind: isLoading || hasError ? 'pending' : 'unavailable',
    },
    ...options,
  ];
}

/**
 * Auto-selects a default conversation when switching to or loading conversation delivery
 * without overriding an already chosen session.
 */
export function resolveAutoSelectedSessionId(
  activeChatSessions: readonly MobileConversationItem[],
  currentSessionId: string,
  defaultSessionId?: string,
): string {
  if (currentSessionId.trim()) return currentSessionId;
  if (activeChatSessions.length === 0) return '';
  if (defaultSessionId && activeChatSessions.some((s) => s.id === defaultSessionId)) {
    return defaultSessionId;
  }
  return activeChatSessions[0]?.id ?? '';
}

/**
 * Determines whether the currently selected sessionId matches the rule's persisted binding
 * on the same target BOT, allowing edits to preserve it ONLY while sessions have not yet
 * finished loading cleanly (cold cache, in-flight load, or fetch error). Once loading
 * completes without error and confirms the session is absent/archived, return false so
 * callers cannot silently submit a dead sessionId.
 */
export function shouldPreserveExistingBoundSession(params: {
  isEdit: boolean;
  existingRule?: Pick<MobileScheduleSummary, 'targetId' | 'sessionId'> | null;
  targetId: string;
  sessionId: string;
  sessionsLoaded?: boolean;
  hasSessionsError?: boolean;
}): boolean {
  const { isEdit, existingRule, targetId, sessionId, sessionsLoaded, hasSessionsError } = params;
  if (sessionsLoaded === true && !hasSessionsError) return false;
  const existingRuleSessionId = existingRule?.sessionId?.trim();
  return Boolean(
    isEdit &&
      existingRuleSessionId &&
      sessionId.trim() === existingRuleSessionId &&
      targetId === existingRule?.targetId,
  );
}

/**
 * Resolves the `sessionId` payload field for `schedules.save`.
 */
export function resolveSavedScheduleSessionId(params: {
  mode: 'bot' | 'flow';
  deliveryMode: ScheduleDeliveryMode;
  sessionId: string;
  targetId: string;
  activeChatSessions: readonly MobileConversationItem[];
  isEdit: boolean;
  existingRule?: Pick<MobileScheduleSummary, 'targetId' | 'sessionId'> | null;
  sessionsLoaded?: boolean;
  hasSessionsError?: boolean;
}): string | undefined {
  const {
    mode,
    deliveryMode,
    sessionId,
    targetId,
    activeChatSessions,
    isEdit,
    existingRule,
    sessionsLoaded,
    hasSessionsError,
  } = params;
  if (mode !== 'bot' || deliveryMode !== 'conversation') return undefined;
  const trimmed = sessionId.trim();
  if (!trimmed) return undefined;
  if (activeChatSessions.some((s) => s.id === trimmed)) return trimmed;
  if (
    shouldPreserveExistingBoundSession({
      isEdit,
      existingRule,
      targetId,
      sessionId: trimmed,
      sessionsLoaded,
      hasSessionsError,
    })
  ) {
    return trimmed;
  }
  return undefined;
}

/**
 * Validates whether the BOT result delivery configuration is ready for submission.
 * Mirrors Desktop `ScheduleEditor.tsx` so conversation delivery always requires a valid target session.
 */
export function isScheduleDeliverySubmittable(params: {
  mode: 'bot' | 'flow';
  deliveryMode: ScheduleDeliveryMode;
  sessionId: string;
  targetId: string;
  activeChatSessions: readonly MobileConversationItem[];
  isEdit: boolean;
  existingRule?: Pick<MobileScheduleSummary, 'targetId' | 'sessionId'> | null;
  sessionsLoaded?: boolean;
  hasSessionsError?: boolean;
}): boolean {
  if (params.mode !== 'bot' || params.deliveryMode !== 'conversation') return true;
  return Boolean(resolveSavedScheduleSessionId(params));
}

/**
 * Resolves an initial target when `creatableBots` / `creatableFlows` hydrate after the
 * schedule editor modal has already opened in `new` mode with an empty `targetId`.
 * When `allowModeFallback` is `false` (user manually switched mode tabs), never snap
 * across modes or redirect via a cross-mode `defaultTarget`.
 */
export function resolveHydratedScheduleTarget(params: {
  isEdit: boolean;
  mode: 'bot' | 'flow';
  targetId: string;
  defaultTarget?: { mode: 'bot' | 'flow'; targetId: string };
  creatableBots: readonly { id: string }[];
  creatableFlows: readonly { id: string }[];
  allowModeFallback?: boolean;
}): { mode: 'bot' | 'flow'; targetId: string } | null {
  const { isEdit, mode, targetId, defaultTarget, creatableBots, creatableFlows, allowModeFallback = true } = params;
  if (isEdit || targetId.trim().length > 0) return null;

  if (defaultTarget?.targetId && (allowModeFallback || defaultTarget.mode === mode)) {
    if (defaultTarget.mode === 'flow' && creatableFlows.some((f) => f.id === defaultTarget.targetId)) {
      return { mode: 'flow', targetId: defaultTarget.targetId };
    }
    if (defaultTarget.mode === 'bot' && creatableBots.some((b) => b.id === defaultTarget.targetId)) {
      return { mode: 'bot', targetId: defaultTarget.targetId };
    }
  }

  if (mode === 'flow' && creatableFlows[0]?.id) {
    return { mode: 'flow', targetId: creatableFlows[0].id };
  }
  if (mode === 'bot' && creatableBots[0]?.id) {
    return { mode: 'bot', targetId: creatableBots[0].id };
  }

  if (allowModeFallback && !defaultTarget?.mode) {
    if (creatableFlows[0]?.id) return { mode: 'flow', targetId: creatableFlows[0].id };
    if (creatableBots[0]?.id) return { mode: 'bot', targetId: creatableBots[0].id };
  }
  return null;
}
