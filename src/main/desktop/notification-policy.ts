import { isInQuietHours, type BotNotificationLevel, type QuietHoursConfig } from '@tidehand/remote-protocol';
import type { Run } from '../../shared/host';
import { terminal } from '../runtime/runs';

export type FlowNotifyPolicy = 'always' | 'on_error_only' | 'never';

export interface RunNotificationOptions {
  flowNotifyPolicy?: FlowNotifyPolicy;
  botNotificationLevel?: BotNotificationLevel;
  quietHours?: QuietHoursConfig;
  nowMs?: number;
}

export interface NotificationDecision {
  deliver: boolean;
  kind?: 'completion' | 'failure';
  reason?:
    | 'not_terminal'
    | 'cancelled'
    | 'internal_trigger'
    | 'no_update'
    | 'policy_never'
    | 'policy_on_error_only'
    | 'bot_muted'
    | 'quiet_hours';
}

export function isProactiveRun(run: Run): boolean {
  const trigger = run.request.trigger;
  const originKind = run.request.origin?.kind;
  return (
    trigger === 'schedule' ||
    trigger === 'proactive' ||
    originKind === 'webhook' ||
    originKind === 'watcher' ||
    originKind === 'wait_wake' ||
    run.result?.proactiveEmitted === true
  );
}

/**
 * Determines whether a terminal run should emit a notification under TideHand's
 * Flow notifyPolicy, BOT notification level, Quiet Hours, and silent no-update rules.
 */
export function evaluateRunNotification(
  run: Run,
  policyOrOptions?: FlowNotifyPolicy | RunNotificationOptions,
): NotificationDecision {
  const opts: RunNotificationOptions =
    typeof policyOrOptions === 'string' ? { flowNotifyPolicy: policyOrOptions } : (policyOrOptions ?? {});
  if (!terminal(run.status)) return { deliver: false, reason: 'not_terminal' };
  if (run.status === 'cancelled') return { deliver: false, reason: 'cancelled' };
  if (
    run.request.trigger === 'memory_review' ||
    run.request.trigger === 'memory_curation' ||
    run.request.trigger === 'flow_retrospective' ||
    run.request.trigger === 'flow_builder' ||
    run.request.trigger === 'follow_up'
  ) {
    return { deliver: false, reason: 'internal_trigger' };
  }
  const hasUnattendedAlert = Boolean(
    run.result?.unattendedBlocked || run.result?.browserAuthRequired || run.result?.mcpAuthRequired,
  );
  if (run.result?.noUpdate === true && !hasUnattendedAlert) {
    return { deliver: false, reason: 'no_update' };
  }
  if (run.result?.deferredToBriefing === true && !hasUnattendedAlert) {
    return { deliver: false, reason: 'quiet_hours' };
  }
  const isFailure = run.status !== 'succeeded' || hasUnattendedAlert;
  const isUrgent = run.request.origin?.urgent === true || run.result?.proactiveUrgent === true;

  if (run.request.executor.kind === 'flow') {
    const policy: FlowNotifyPolicy = opts.flowNotifyPolicy ?? 'always';
    if (policy === 'never') return { deliver: false, reason: 'policy_never' };
    if (policy === 'on_error_only' && !isFailure) {
      return { deliver: false, reason: 'policy_on_error_only' };
    }
  } else if (run.request.executor.kind === 'bot') {
    if (opts.botNotificationLevel === 'muted' && !isFailure) {
      return { deliver: false, reason: 'bot_muted' };
    }
  }

  if (opts.quietHours?.enabled && isInQuietHours(opts.nowMs ?? Date.now(), opts.quietHours)) {
    const allowBypass = opts.quietHours.allowUrgent && (isFailure || isUrgent);
    if (!allowBypass) {
      return { deliver: false, reason: 'quiet_hours' };
    }
  }

  return {
    deliver: true,
    kind: isFailure ? 'failure' : 'completion',
  };
}
