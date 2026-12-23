import {
  aggregateAvatarStates,
  type AvatarLiveState,
  type AvatarRunSnapshot,
  resolveEntityAvatarState,
} from '@tidehand/avatar-kit';
import { isReadonlyDelegatedApproval, type EntityAttentionEntry } from '@tidehand/remote-protocol';
import type { Run } from '../../../shared/host';

/**
 * Returns the set of `runId`s whose pending attention items are exclusively
 * read-only delegated approvals (no actionable pending item for the viewer).
 */
export function collectReadonlyDelegatedRunIds<
  T extends {
    runId?: string;
    status?: string;
    kind?: string;
    approvalViewMode?: unknown;
    delegatedToOwner?: unknown;
  },
>(attentions: readonly T[], isPendingAttention: (item: T) => boolean): ReadonlySet<string> {
  const readonlyIds = new Set<string>();
  const actionableIds = new Set<string>();
  for (const item of attentions) {
    if (!item || typeof item.runId !== 'string' || !item.runId || !isPendingAttention(item)) continue;
    if (isReadonlyDelegatedApproval(item as never)) readonlyIds.add(item.runId);
    else actionableIds.add(item.runId);
  }
  for (const id of actionableIds) readonlyIds.delete(id);
  return readonlyIds;
}

const RECENT_TERMINAL_WINDOW_MS = 10 * 60 * 1000;
const INTERNAL_NON_UNREAD_TRIGGERS = new Set(['object_call', 'follow_up', 'memory_review']);

export function runToAvatarSnapshot(
  run: Run,
  options: { selected?: boolean; now?: number; seenAt?: number; readonlyDelegatedRunIds?: ReadonlySet<string> } = {},
): AvatarRunSnapshot {
  const now = options.now ?? Date.now();
  const hasActiveToolStep = (run.steps ?? []).some((step) => step.status === 'running');
  const endedAt = run.endedAt ?? run.createdAt;
  const isRecent = now - endedAt <= RECENT_TERMINAL_WINDOW_MS;
  const seenAt = options.seenAt ?? 0;
  // Internal background runs (cross-BOT delegation calls, follow-up evaluations, memory reviews)
  // never appear in the user's primary chat transcript, so they should not emit a persistent
  // "unread done" green dot once finished (active running/waiting states are still preserved).
  const isUserFacingCompletion = !INTERNAL_NON_UNREAD_TRIGGERS.has(run.request.trigger);
  const unviewed = !options.selected && isRecent && endedAt > seenAt && isUserFacingCompletion;
  const effectiveStatus =
    run.status === 'waiting_approval' && options.readonlyDelegatedRunIds?.has(run.id) ? 'running' : run.status;
  return {
    status: effectiveStatus,
    hasActiveToolStep,
    unreadError: unviewed && (run.status === 'failed' || run.status === 'interrupted'),
    unreadDone: unviewed && run.status === 'succeeded',
  };
}

/**
 * Computes live 7-state avatar statuses for all visible BOTs, Flows, and Group Chats
 * from active runs, structured entity attention (`decide` vs `fix`), and availability flags.
 */
export function computeEntityAvatarStates(input: {
  runs: readonly Run[];
  waitingKeys: ReadonlySet<string>;
  attentionMap?: ReadonlyMap<string, EntityAttentionEntry>;
  readonlyDelegatedRunIds?: ReadonlySet<string>;
  bots: readonly { id: string; archived?: boolean; unreadCount?: number }[];
  flows: readonly { id: string; archived?: boolean; paused?: boolean; activeRunStatus?: string }[];
  groupChats?: readonly { id: string; archived?: boolean; unreadCount?: number; memberBotIds: readonly string[] }[];
  selectedKey?: string;
  seenAtByKey?: ReadonlyMap<string, number>;
  hostOnline?: boolean;
}): ReadonlyMap<string, AvatarLiveState> {
  const now = Date.now();
  const runsByKey = new Map<string, AvatarRunSnapshot[]>();

  const pushRun = (key: string, run: Run) => {
    const list = runsByKey.get(key) ?? [];
    list.push(
      runToAvatarSnapshot(run, {
        selected: input.selectedKey === key,
        seenAt: input.seenAtByKey?.get(key),
        now,
        readonlyDelegatedRunIds: input.readonlyDelegatedRunIds,
      }),
    );
    runsByKey.set(key, list);
  };

  for (const run of input.runs) {
    if (run.request.trigger === 'group_message' && typeof run.request.target.groupChatId === 'string') {
      pushRun(`group:${run.request.target.groupChatId}`, run);
      continue;
    }
    if (run.request.executor.kind === 'bot') {
      pushRun(`bot:${run.request.executor.id}`, run);
    } else if (run.request.executor.kind === 'flow') {
      pushRun(`flow:${run.request.executor.id}`, run);
    }
  }

  const resolveAttentionFlags = (key: string) => {
    const att = input.attentionMap?.get(key);
    if (att) {
      return {
        hasWaitingDecision: att.decideCount > 0,
        hasActionableError: att.fixCount > 0,
      };
    }
    return {
      hasWaitingDecision: input.waitingKeys.has(key),
      hasActionableError: false,
    };
  };

  const states = new Map<string, AvatarLiveState>();

  for (const bot of input.bots) {
    const key = `bot:${bot.id}`;
    const baseRuns = runsByKey.get(key) ?? [];
    const hasPersistentUnread = typeof bot.unreadCount === 'number' && bot.unreadCount > 0 && input.selectedKey !== key;
    const effectiveRuns = hasPersistentUnread
      ? [...baseRuns, { status: 'succeeded', hasActiveToolStep: false, unreadError: false, unreadDone: true }]
      : baseRuns;
    const flags = resolveAttentionFlags(key);
    states.set(
      key,
      resolveEntityAvatarState({
        runs: effectiveRuns,
        hasWaitingDecision: flags.hasWaitingDecision,
        hasActionableError: flags.hasActionableError,
        archived: bot.archived,
        hostOnline: input.hostOnline,
      }),
    );
  }

  for (const flow of input.flows) {
    const key = `flow:${flow.id}`;
    const baseRuns = runsByKey.get(key) ?? [];
    const effectiveRuns =
      baseRuns.length === 0 && flow.activeRunStatus
        ? [{ status: flow.activeRunStatus, hasActiveToolStep: flow.activeRunStatus === 'running' }]
        : baseRuns;
    const flags = resolveAttentionFlags(key);
    states.set(
      key,
      resolveEntityAvatarState({
        runs: effectiveRuns,
        hasWaitingDecision: flags.hasWaitingDecision,
        hasActionableError: flags.hasActionableError,
        archived: flow.archived,
        paused: flow.paused,
        hostOnline: input.hostOnline,
      }),
    );
  }

  for (const gc of input.groupChats ?? []) {
    const key = `group:${gc.id}`;
    const baseRuns = runsByKey.get(key) ?? [];
    const hasPersistentUnread = typeof gc.unreadCount === 'number' && gc.unreadCount > 0 && input.selectedKey !== key;
    const effectiveRuns = hasPersistentUnread
      ? [...baseRuns, { status: 'succeeded', hasActiveToolStep: false, unreadError: false, unreadDone: true }]
      : baseRuns;
    const flags = resolveAttentionFlags(key);
    const directState = resolveEntityAvatarState({
      runs: effectiveRuns,
      hasWaitingDecision: flags.hasWaitingDecision,
      hasActionableError: flags.hasActionableError,
      archived: gc.archived,
      hostOnline: input.hostOnline,
    });
    states.set(key, aggregateAvatarStates([directState]));
  }

  return states;
}
