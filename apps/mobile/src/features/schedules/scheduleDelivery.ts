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
 * on the same target BOT, allowing edits to preserve it even before sessions finish loading.
 */
export function shouldPreserveExistingBoundSession(params: {
  isEdit: boolean;
  existingRule?: Pick<MobileScheduleSummary, 'targetId' | 'sessionId'> | null;
  targetId: string;
  sessionId: string;
}): boolean {
  const { isEdit, existingRule, targetId, sessionId } = params;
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
}): string | undefined {
  const { mode, deliveryMode, sessionId, targetId, activeChatSessions, isEdit, existingRule } = params;
  if (mode !== 'bot' || deliveryMode !== 'conversation') return undefined;
  const trimmed = sessionId.trim();
  if (!trimmed) return undefined;
  if (activeChatSessions.some((s) => s.id === trimmed)) return trimmed;
  if (shouldPreserveExistingBoundSession({ isEdit, existingRule, targetId, sessionId: trimmed })) {
    return trimmed;
  }
  return undefined;
}

/**
 * Validates whether the BOT result delivery configuration is ready for submission.
 * Mirrors Desktop `ScheduleEditor.tsx` so conversation delivery always requires a target session.
 */
export function isScheduleDeliverySubmittable(params: {
  mode: 'bot' | 'flow';
  deliveryMode: ScheduleDeliveryMode;
  sessionId: string;
  targetId: string;
  activeChatSessions: readonly MobileConversationItem[];
  isEdit: boolean;
  existingRule?: Pick<MobileScheduleSummary, 'targetId' | 'sessionId'> | null;
}): boolean {
  if (params.mode !== 'bot' || params.deliveryMode !== 'conversation') return true;
  return Boolean(resolveSavedScheduleSessionId(params));
}
