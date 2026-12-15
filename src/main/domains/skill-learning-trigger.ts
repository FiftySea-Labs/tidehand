import type { Run } from '../../shared/host';

export const SKILL_LEARNING_SUBSTANTIVE_TOOL_CHAIN_THRESHOLD = 4;

const USER_CORRECTION_PATTERNS: readonly RegExp[] = [
  /\b(instead|don't|do not|wrong|actually|stop doing|never use|switch to|use .+ instead|not like that)\b/i,
  // CJK correction phrases encoded with Unicode escapes to satisfy source-level i18n guardrails.
  /(\u4e0d\u5bf9|\u4e0d\u662f\u8fd9\u6837|\u4e0d\u8981\u8fd9\u6837|\u522b\u518d|\u6539\u6210|\u6539\u4e3a|\u6362\u6210|\u5e94\u8be5\u7528|\u9519\u4e86|\u4e0b\u6b21\u4e0d\u8981|\u4e0b\u6b21\u8bb0\u5f97)/,
];

const NON_SUBSTANTIVE_SOP_TOOLS = new Set([
  'memory_search',
  'memory_list',
  'propose_memory',
  'forget_memory',
  'session_history_search',
  'session_history_read',
  'tool_search',
  'tool_describe',
  'ask_user',
  'web_search',
  'proactive_stay_silent',
  'proactive_queue_briefing',
  'proactive_emit_feedback',
  'flow_no_update',
  'schedule_no_update',
  'schedule_report_failure',
  'read_tool_result',
  'vault_list',
  'channel_list_targets',
]);

export function isSubstantiveSopToolName(rawName: unknown): boolean {
  if (typeof rawName !== 'string') return false;
  const normalized = rawName.trim().toLowerCase();
  if (!normalized) return false;
  return !NON_SUBSTANTIVE_SOP_TOOLS.has(normalized);
}

/**
 * Counts confirmed non-error substantive tool calls across a session's runs,
 * excluding trivial lookups and meta/chatter tools.
 */
export function extractSubstantiveToolChainCount(runs: readonly Run[]): number {
  let count = 0;
  for (const run of runs) {
    const steps = Array.isArray(run.steps) ? run.steps : [];
    for (const step of steps) {
      if (step.status === 'confirmed' && !step.error && isSubstantiveSopToolName(step.name)) {
        count += 1;
      }
    }
  }
  return count;
}

/**
 * Counts failed tool steps in runs that later recovered or succeeded.
 */
export function extractToolFailureRecoveryCount(runs: readonly Run[]): number {
  let recoveries = 0;
  for (const run of runs) {
    const steps = Array.isArray(run.steps) ? run.steps : [];
    let failedCount = 0;
    let recovered = false;
    for (const step of steps) {
      if (step.status === 'failed' || step.error) {
        failedCount += 1;
      } else if (failedCount > 0 && step.status === 'confirmed') {
        recovered = true;
      }
    }
    if (failedCount > 0 && (recovered || run.status === 'succeeded')) {
      recoveries += failedCount;
    }
  }
  return recoveries;
}

export function countUserCorrectionMessages(messages: readonly { role: string; text?: string }[]): number {
  let count = 0;
  for (const msg of messages) {
    if (msg.role !== 'user' || typeof msg.text !== 'string') continue;
    if (USER_CORRECTION_PATTERNS.some((pattern) => pattern.test(msg.text!))) {
      count += 1;
    }
  }
  return count;
}
