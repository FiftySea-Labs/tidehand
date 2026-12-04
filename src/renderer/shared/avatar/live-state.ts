import {
  aggregateAvatarStates,
  type AvatarLiveState,
  type AvatarRunSnapshot,
  resolveEntityAvatarState,
} from '@tidehand/avatar-kit';
import type { Run } from '../../../shared/host';

const RECENT_TERMINAL_WINDOW_MS = 10 * 60 * 1000;
const INTERNAL_NON_UNREAD_TRIGGERS = new Set(['object_call', 'follow_up', 'memory_review']);

export function runToAvatarSnapshot(
  run: Run,
  options: { selected?: boolean; now?: number; seenAt?: number } = {},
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
  return {
    status: run.status,
    hasActiveToolStep,
    unreadError: unviewed && (run.status === 'failed' || run.status === 'interrupted'),
    unreadDone: unviewed && run.status === 'succeeded',
  };
}

/**
 * Computes live 7-state avatar statuses for all visible BOTs, Flows, and Group Chats
 * from the active run list, pending attention keys, and availability flags.
 */
export function computeEntityAvatarStates(input: {
  runs: readonly Run[];
  waitingKeys: ReadonlySet<string>;
  bots: readonly { id: string; archived?: boolean; unreadCount?: number }[];
  flows: readonly { id: string; archived?: boolean; paused?: boolean }[];
  groupChats?: readonly { id: string; archived?: boolean; memberBotIds: readonly string[] }[];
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

  const states = new Map<string, AvatarLiveState>();

  for (const bot of input.bots) {
    const key = `bot:${bot.id}`;
    const baseRuns = runsByKey.get(key) ?? [];
    const hasPersistentUnread = typeof bot.unreadCount === 'number' && bot.unreadCount > 0 && input.selectedKey !== key;
    const effectiveRuns = hasPersistentUnread
      ? [...baseRuns, { status: 'succeeded', hasActiveToolStep: false, unreadError: false, unreadDone: true }]
      : baseRuns;
    states.set(
      key,
      resolveEntityAvatarState({
        runs: effectiveRuns,
        hasPendingAttention: input.waitingKeys.has(key),
        archived: bot.archived,
        hostOnline: input.hostOnline,
      }),
    );
  }

  for (const flow of input.flows) {
    const key = `flow:${flow.id}`;
    states.set(
      key,
      resolveEntityAvatarState({
        runs: runsByKey.get(key),
        hasPendingAttention: input.waitingKeys.has(key),
        archived: flow.archived,
        paused: flow.paused,
        hostOnline: input.hostOnline,
      }),
    );
  }

  for (const gc of input.groupChats ?? []) {
    const key = `group:${gc.id}`;
    const directState = resolveEntityAvatarState({
      runs: runsByKey.get(key),
      hasPendingAttention: input.waitingKeys.has(key),
      archived: gc.archived,
      hostOnline: input.hostOnline,
    });
    states.set(key, aggregateAvatarStates([directState]));
  }

  return states;
}
