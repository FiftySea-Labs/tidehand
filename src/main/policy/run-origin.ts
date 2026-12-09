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
    run.request.origin?.unattended === true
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
 * Returns true for interactive owner-initiated `object_call` delegation runs
 * (e.g., `delegate_to_bot`, `invoke_bot`, `start_bot_task`, or `start_side_task`
 * triggered from interactive chats or manual Flow runs, excluding unattended
 * schedule, proactive, webhook, watcher, or wait_wake ancestry).
 */
export function isInteractiveDelegationCall(run: Run): boolean {
  return run.request.trigger === 'object_call' && !isUnattendedFailClosedRun(run);
}
