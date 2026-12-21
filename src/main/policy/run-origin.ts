import type { Run } from '../../shared/host';

/**
 * Single source of truth for whether a run is executing unattended (scheduled,
 * schedule trial, or webhook-triggered) and must fail closed immediately instead
 * of parking in `waiting_approval` for 24 hours on implicit tool approval gates.
 * Explicit Flow DAG `approval` checkpoint nodes are handled separately.
 */
export function isUnattendedFailClosedRun(run: Run): boolean {
  return (
    run.request.trigger === 'schedule' ||
    run.request.trigger === 'schedule_trial' ||
    run.request.trigger === 'proactive' ||
    run.request.origin?.kind === 'webhook' ||
    run.request.origin?.kind === 'watcher' ||
    run.request.origin?.kind === 'wait_wake' ||
    run.request.origin?.kind === 'outbound_mcp' ||
    run.request.origin?.unattended === true
  );
}

/**
 * Canonical predicate for whether a run must fail closed immediately on
 * implicit tool approval gates instead of pausing in `waiting_approval`.
 * Covers all unattended origins (schedules, webhooks, watchers, proactive)
 * as well as detached async background tasks (`asyncTask` / `detachFromParent`).
 */
export function shouldFailClosedOnApproval(run: Run): boolean {
  return (
    isUnattendedFailClosedRun(run) || run.request.origin?.asyncTask === true || run.request.detachFromParent === true
  );
}

/**
 * Returns true only for genuine interactive human-initiated `bot_message` turns
 * (excluding webhook, wait_wake, watcher, schedule, proactive, or unattended runs).
 */
export function isInteractiveBotMessage(run: Run): boolean {
  return run.request.trigger === 'bot_message' && !isUnattendedFailClosedRun(run);
}

/**
 * Returns true for non-unattended `object_call` delegation runs (excluding
 * schedule, schedule_trial, proactive, webhook, watcher, wait_wake, or other
 * unattended fail-closed ancestry). Callers must still enforce non-owner and
 * external group channel boundaries independently.
 */
export function isInteractiveDelegationCall(run: Run): boolean {
  return run.request.trigger === 'object_call' && !isUnattendedFailClosedRun(run);
}

/**
 * Single source of truth for whether interactive browser login handoff
 * (`browser_handoff`) must be disabled for a run. Manual interactive Flows and
 * their delegated child BOTs are treated consistently with interactive BOT chats;
 * unattended runs (schedules, webhooks, watchers, proactive, detached async tasks),
 * non-owner runs, and group chats disable interactive handoff and record
 * `browserAuthRequired` instead.
 */
export function isBrowserHandoffUnavailable(
  run: Run,
  ctx: {
    readonly nonOwnerRun: boolean;
    readonly isGroupChannel: boolean;
    readonly isNativeGroupChat: boolean;
  },
): boolean {
  return shouldFailClosedOnApproval(run) || ctx.nonOwnerRun || ctx.isGroupChannel || ctx.isNativeGroupChat;
}
