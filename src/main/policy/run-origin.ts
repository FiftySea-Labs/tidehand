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
 * Returns true when a run is an internal/background meta-execution (memory review/curation,
 * follow-up, proactive check-in, flow builder/retrospective, session title, or read-only
 * subagent) that must always run in `host_controlled_strict` mode.
 */
export function isInternalMetaExecutionRun(run: Run): boolean {
  return (
    run.request.trigger === 'memory_review' ||
    run.request.trigger === 'memory_curation' ||
    run.request.trigger === 'flow_retrospective' ||
    run.request.trigger === 'flow_builder' ||
    run.request.trigger === 'session_title' ||
    run.request.trigger === 'follow_up' ||
    run.request.trigger === 'proactive' ||
    run.request.origin?.readOnlyOnly === true
  );
}

/**
 * Returns true when a run is explicitly forced into `host_controlled_strict` mode
 * via origin/prepared metadata or restricted ephemeral subagent configuration.
 */
export function isForcedStrictExecutionRun(run: Run, metadata?: Record<string, unknown>): boolean {
  return (
    run.request.origin?.toolExecutionMode === 'host_controlled_strict' ||
    metadata?.toolExecutionMode === 'host_controlled_strict' ||
    (run.request.origin?.ephemeralSubagent === true &&
      (run.request.origin?.mountWorkspace === false || run.request.origin?.subagentHasCustomToolFilter === true))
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

const OUTBOUND_MCP_ALWAYS_BLOCKED_TOOLS: ReadonlySet<string> = new Set([
  'vault_list',
  'request_secret_handoff',
  'browser_fill_secret',
  'capture_screen',
  'open_settings_link',
  'app_settings_update',
  'app_settings_reset',
  'request_mcp_setup',
  'ssh_manage_host',
  'watcher_create',
  'watcher_set_enabled',
  'webhook_create',
  'webhook_set_enabled',
  'create_bot',
  'update_bot',
  'archive_bot',
  'manage_bot_group',
  'manage_group_chat',
  'create_flow',
  'update_flow',
  'delete_flow',
  'propose_memory',
  'forget_memory',
]);

const OUTBOUND_MCP_SCHEDULE_MUTATION_TOOLS: ReadonlySet<string> = new Set([
  'schedule_create',
  'schedule_update',
  'schedule_set_enabled',
  'schedule_delete',
  'schedule_run_now',
  'schedule_complete',
]);

const OUTBOUND_MCP_EXTERNAL_CHANNEL_TOOLS: ReadonlySet<string> = new Set([
  'channel_list_targets',
  'channel_send_message',
  'channel_send_file',
]);

/**
 * Authoritative tool boundary for runs launched through the local Outbound MCP Server.
 * Shared identically by `register-tools.ts` (schema filtering) and `tools.ts` (execution guard).
 */
export function isOutboundMcpToolBlocked(origin: Record<string, unknown> | undefined, toolName: string): boolean {
  if (!origin || origin.kind !== 'outbound_mcp') return false;
  if (OUTBOUND_MCP_ALWAYS_BLOCKED_TOOLS.has(toolName)) return true;
  if (origin.disableScheduleCreate !== false && OUTBOUND_MCP_SCHEDULE_MUTATION_TOOLS.has(toolName)) return true;
  if (origin.disableExternalChannels !== false && OUTBOUND_MCP_EXTERNAL_CHANNEL_TOOLS.has(toolName)) return true;
  if (origin.disableComputerUse !== false && toolName.startsWith('computer_')) return true;
  return false;
}
