/**
 * Unified 7-state live avatar arbiter for TideHand BOTs, Group Chats, and Flows.
 *
 * Strict precedence ensures blocking or actionable conditions are never masked
 * by lower-priority background work:
 *   waiting > error > working > thinking > done > idle > offline
 */

export const AVATAR_LIVE_STATES = ['waiting', 'error', 'working', 'thinking', 'done', 'idle', 'offline'] as const;
export type AvatarLiveState = (typeof AVATAR_LIVE_STATES)[number];

export const AVATAR_STATE_PRIORITY: readonly AvatarLiveState[] = AVATAR_LIVE_STATES;

export interface AvatarRunSnapshot {
  status: string;
  hasActiveToolStep?: boolean;
  /** True when the run failed or interrupted and has not yet been acknowledged. */
  unreadError?: boolean;
  /** True when the run succeeded and has not yet been viewed (or just settled). */
  unreadDone?: boolean;
}

export interface ResolveAvatarStateInput {
  runs?: readonly AvatarRunSnapshot[];
  /** Legacy alias for `hasWaitingDecision` (blocking human decision such as approval/input). */
  hasPendingAttention?: boolean;
  /** True when the entity has a blocking decision waiting on the user (`waiting`). */
  hasWaitingDecision?: boolean;
  /** True when the entity has an actionable failure or paused automation needing a fix (`error`). */
  hasActionableError?: boolean;
  archived?: boolean;
  paused?: boolean;
  hostOnline?: boolean;
}

const THINKING_RUN_STATUSES = new Set(['queued', 'preparing', 'dispatching']);
const WAITING_RUN_STATUSES = new Set(['waiting_approval', 'waiting_input']);
const ERROR_RUN_STATUSES = new Set(['failed', 'interrupted']);

/**
 * Resolves a single entity's highest-priority live avatar state from its
 * active/recent runs, pending decision/error flags, and availability flags.
 */
export function resolveEntityAvatarState(input: ResolveAvatarStateInput): AvatarLiveState {
  if (input.archived || input.paused || input.hostOnline === false) {
    return 'offline';
  }

  const runs = input.runs ?? [];

  if (
    input.hasWaitingDecision ||
    input.hasPendingAttention ||
    runs.some((run) => WAITING_RUN_STATUSES.has(run.status))
  ) {
    return 'waiting';
  }

  if (input.hasActionableError || runs.some((run) => run.unreadError && ERROR_RUN_STATUSES.has(run.status))) {
    return 'error';
  }

  if (runs.some((run) => run.status === 'running' && run.hasActiveToolStep)) {
    return 'working';
  }

  if (runs.some((run) => run.status === 'running' || THINKING_RUN_STATUSES.has(run.status))) {
    return 'thinking';
  }

  if (runs.some((run) => run.unreadDone && run.status === 'succeeded')) {
    return 'done';
  }

  return 'idle';
}

/**
 * Aggregates multiple states (e.g. members of a group chat or concurrent runs)
 * using the canonical priority order, treating `offline` below `idle` so one
 * idle member keeps the aggregate online.
 */
export function aggregateAvatarStates(states: readonly AvatarLiveState[]): AvatarLiveState {
  if (states.length === 0) return 'idle';
  for (const state of AVATAR_STATE_PRIORITY) {
    if (states.includes(state)) return state;
  }
  return 'idle';
}

/** Whether a live avatar state warrants continuous animation on an active row. */
export function isAnimatedAvatarState(state: AvatarLiveState): boolean {
  return state === 'working' || state === 'thinking' || state === 'waiting';
}
