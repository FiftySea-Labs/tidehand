import type { Run } from '../../shared/host';
import { terminal } from '../runtime/runs';

export type FlowNotifyPolicy = 'always' | 'on_error_only' | 'never';

export interface NotificationDecision {
  deliver: boolean;
  kind?: 'completion' | 'failure';
  reason?: 'not_terminal' | 'cancelled' | 'internal_trigger' | 'no_update' | 'policy_never' | 'policy_on_error_only';
}

/**
 * Determines whether a terminal run should emit a desktop notification under
 * TideHand's Flow notification and quiet-skip rules (F08 / F15).
 */
export function evaluateRunNotification(run: Run, flowNotifyPolicy?: FlowNotifyPolicy): NotificationDecision {
  if (!terminal(run.status)) return { deliver: false, reason: 'not_terminal' };
  if (run.status === 'cancelled') return { deliver: false, reason: 'cancelled' };
  if (run.request.trigger === 'memory_review' || run.request.trigger === 'follow_up') {
    return { deliver: false, reason: 'internal_trigger' };
  }
  const hasUnattendedAlert = Boolean(run.result?.unattendedBlocked || run.result?.browserAuthRequired);
  if (run.result?.noUpdate === true && !hasUnattendedAlert) {
    return { deliver: false, reason: 'no_update' };
  }
  if (run.request.executor.kind === 'flow') {
    const policy: FlowNotifyPolicy = flowNotifyPolicy ?? 'always';
    if (policy === 'never') return { deliver: false, reason: 'policy_never' };
    if (policy === 'on_error_only' && run.status === 'succeeded' && !hasUnattendedAlert) {
      return { deliver: false, reason: 'policy_on_error_only' };
    }
  }
  return {
    deliver: true,
    kind: run.status === 'succeeded' && !hasUnattendedAlert ? 'completion' : 'failure',
  };
}
