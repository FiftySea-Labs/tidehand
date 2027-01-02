/**
 * Pure renderer query helpers for TideHand Desktop:
 * 1. `stabilizeQueryData`: structural sharing over IPC JSON payloads so SolidJS 2.0 `<For>`
 *    preserves DOM node identity (`===`) for every unchanged row across refetches.
 * 2. `inferWatchedScopes` / `shouldRefreshForScopes`: topic-based filtering so high-frequency
 *    streaming `runs:delta` events never trigger unrelated IPC/E2EE refetches.
 */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function extractItemKey(item: unknown): string | undefined {
  if (!isPlainObject(item)) return undefined;
  // Prioritize `(connectionId, id)` (the unique SQLite primary key per model row)
  // over `modelKey`, because multi-account pooled providers intentionally share
  // the same `modelKey` across connections.
  const connectionId = item.connectionId;
  const id = item.id;
  if (typeof connectionId === 'string' && connectionId.length > 0 && typeof id === 'string' && id.length > 0) {
    return `conn:${connectionId}:id:${id}`;
  }
  const modelKey = item.modelKey;
  if (typeof modelKey === 'string' && modelKey.length > 0) return `modelKey:${modelKey}`;
  if (typeof id === 'string' && id.length > 0) return `id:${id}`;
  const runId = item.runId;
  if (typeof runId === 'string' && runId.length > 0) return `run:${runId}`;
  const path = item.path;
  if (typeof path === 'string' && path.length > 0) return `path:${path}`;
  const key = item.key;
  if (typeof key === 'string' && key.length > 0) return `key:${key}`;
  return undefined;
}

/**
 * Reconciles a freshly deserialized IPC payload `next` against `prev`, preserving
 * exact object/array references for any unchanged subtrees or keyed array items.
 */
export function stabilizeQueryData<T>(prev: T | undefined, next: T): T {
  if (prev === undefined || prev === next) return next;
  if (typeof prev !== 'object' || typeof next !== 'object' || prev === null || next === null) {
    return Object.is(prev, next) ? prev : next;
  }

  if (Array.isArray(prev) && Array.isArray(next)) {
    if (prev.length === 0 && next.length === 0) return prev;

    // Build key lookup when items expose a unique stable identifier across both
    // `prev` and `next`; fall back to positional matching for any ambiguous duplicate
    // key so distinct entries never alias onto the same previous object reference.
    const prevByKey = new Map<string, unknown>();
    const duplicateKeys = new Set<string>();
    let hasKeys = false;
    for (let i = 0; i < prev.length; i++) {
      const k = extractItemKey(prev[i]);
      if (k !== undefined) {
        if (prevByKey.has(k)) {
          duplicateKeys.add(k);
        } else {
          prevByKey.set(k, prev[i]);
        }
        hasKeys = true;
      }
    }
    const seenNextKeys = new Set<string>();
    const nextKeys = new Array<string | undefined>(next.length);
    for (let i = 0; i < next.length; i++) {
      const k = extractItemKey(next[i]);
      nextKeys[i] = k;
      if (k !== undefined) {
        if (seenNextKeys.has(k)) {
          duplicateKeys.add(k);
        } else {
          seenNextKeys.add(k);
        }
      }
    }
    for (const dup of duplicateKeys) {
      prevByKey.delete(dup);
    }

    const usedPrevKeys = new Set<string>();
    let allIdentical = prev.length === next.length;
    const result = new Array<unknown>(next.length);
    for (let i = 0; i < next.length; i++) {
      const nextItem = next[i];
      const key = hasKeys ? nextKeys[i] : undefined;
      let candidatePrev: unknown;
      if (key !== undefined && !duplicateKeys.has(key) && !usedPrevKeys.has(key)) {
        usedPrevKeys.add(key);
        candidatePrev = prevByKey.get(key);
      } else if (i < prev.length) {
        candidatePrev = prev[i];
      }
      const stabilized = candidatePrev !== undefined ? stabilizeQueryData(candidatePrev, nextItem) : nextItem;
      result[i] = stabilized;
      if (allIdentical && stabilized !== prev[i]) {
        allIdentical = false;
      }
    }
    return (allIdentical ? prev : result) as unknown as T;
  }

  if (isPlainObject(prev) && isPlainObject(next)) {
    const nextKeys = Object.keys(next);
    const prevKeys = Object.keys(prev);
    let allIdentical = nextKeys.length === prevKeys.length;
    const out: Record<string, unknown> = {};
    for (let i = 0; i < nextKeys.length; i++) {
      const k = nextKeys[i]!;
      const hasPrev = Object.hasOwn(prev, k);
      const stabilized = hasPrev ? stabilizeQueryData(prev[k], next[k]) : next[k];
      out[k] = stabilized;
      if (allIdentical && (!hasPrev || stabilized !== prev[k])) {
        allIdentical = false;
      }
    }
    return (allIdentical ? prev : out) as unknown as T;
  }

  return next;
}

/**
 * Maps host IPC query action names to the SQLite/runtime change scopes that can affect them.
 * Returns `null` for unknown actions (safe wildcard fallback).
 */
export function inferWatchedScopes(action: string): readonly string[] | null {
  if (action.startsWith('runs.')) {
    return ['runs', 'runs:delta', 'runs:step', 'run_events', 'run_attempts'];
  }
  if (action.startsWith('attention.')) {
    return ['attention_requests', 'attention_responses', 'runs'];
  }
  if (action.startsWith('inbox.')) {
    // Watch every domain table contributing to Unified Inbox while strictly excluding high-frequency `runs:delta`.
    return [
      'inbox_triage',
      'attention_requests',
      'attention_responses',
      'runs',
      'memory_candidates',
      'project_memory_proposals',
      'flow_optimization_suggestions',
      'skill_learning_suggestions',
      'follow_ups',
      'pending_briefings',
      'bot_sessions',
      'group_sessions',
      'bots',
      'flows',
      'group_chats',
      'model_connections',
      'channels',
      'schedule_occurrences',
      'workspace_watchers',
      'proactive_configs',
      'remote_devices',
      'browser_profiles',
      'computer_use_settings',
      'mcp_servers',
      'host_security_alerts',
      'messages',
      'schedules',
      'skills',
    ];
  }
  if (action === 'conversations.page') {
    // Streaming text deltas live in `runs.list`; persisted messages only change on `messages` writes
    // (send, settle, edit, delete, rewind, compact) — never on read-cursor/pin/rename `bot_sessions` writes.
    return ['messages'];
  }
  if (action === 'conversations.search') {
    return ['messages', 'bot_sessions'];
  }
  if (action === 'conversations.context') {
    return ['bot_sessions', 'bots', 'messages', 'session_compactions', 'runs:usage'];
  }
  if (action === 'conversations.list' || action.startsWith('conversations.')) {
    return ['bot_sessions', 'bots', 'messages', 'session_compactions'];
  }
  if (action.startsWith('bots.') || action.startsWith('botGroups.') || action.startsWith('sidebarPrefs.')) {
    return ['bots', 'bot_groups', 'sidebar_prefs', 'sidebar_preferences', 'bot_sessions'];
  }
  if (action === 'groupChats.messages.page') {
    return ['group_messages', 'group_rounds'];
  }
  if (action.startsWith('groupChats.messages')) {
    return ['group_messages', 'group_sessions', 'group_rounds'];
  }
  if (action.startsWith('groupChats.')) {
    return ['group_chats', 'group_sessions', 'group_rounds', 'bots'];
  }
  if (action === 'flows.history') {
    return ['runs', 'flows'];
  }
  if (action === 'flows.retrospective.list') {
    return ['flows', 'flow_optimization_suggestions', 'flow_retrospective_state', 'runs'];
  }
  if (action.startsWith('flows.') || action.startsWith('flowGroups.')) {
    return [
      'flows',
      'flow_groups',
      'flow_definition_versions',
      'flow_optimization_suggestions',
      'flow_retrospective_state',
    ];
  }
  if (action === 'schedules.readiness') {
    return ['bots', 'flows', 'schedules'];
  }
  if (action.startsWith('schedules.')) {
    return ['schedules', 'schedule_occurrences', 'schedule_open_items', 'runs'];
  }
  if (action.startsWith('turnChanges.')) {
    return ['turn_change_sets', 'turn_change_details'];
  }
  if (action.startsWith('controlActions.')) {
    return ['control_actions'];
  }
  if (action.startsWith('workspace.') || action.startsWith('workspaceFiles.')) {
    // Never scan the filesystem on every streaming token delta.
    return ['turn_change_sets', 'workspace_files', 'grants', 'bots'];
  }
  if (action === 'projects.list') {
    // Project catalog metadata & pending automation consent counts never depend on per-turn chat messages,
    // session read cursors, or run executions.
    return [
      'projects',
      'project_automation_consents',
      'project_file_index',
      'project_memory_proposals',
      'project_files',
      'bots',
      'group_chats',
      'flows',
      'schedules',
      'workspace_watchers',
    ];
  }
  if (action.startsWith('projects.')) {
    return [
      'projects',
      'project_automation_consents',
      'project_file_index',
      'project_memory_proposals',
      'project_files',
      'bots',
      'group_chats',
      'flows',
      'schedules',
      'schedule_occurrences',
      'workspace_watchers',
      'bot_sessions',
      'group_sessions',
      'messages',
      'group_messages',
      'turn_change_sets',
      'runs',
    ];
  }
  if (action.startsWith('worktrees.')) {
    return ['turn_change_sets', 'workspace_files', 'bots', 'runs'];
  }
  if (action.startsWith('profile.')) {
    return ['global_user_profile', 'remote_principals'];
  }
  if (action.startsWith('memory.')) {
    return [
      'memories',
      'memory_candidates',
      'memory_revisions',
      'memory_review_settings',
      'memory_reviews',
      'memory_review_cursors',
      'memory_epochs',
      'memory_change_log',
      'memory_curation_batches',
      'memory_curation_state',
      'memory_readd_guards',
    ];
  }
  if (action.startsWith('followUps.')) {
    return ['follow_ups', 'follow_up_settings', 'runs'];
  }
  if (action.startsWith('usage.')) {
    return ['usage', 'runs', 'settings', 'model_connection_quota'];
  }
  if (action.startsWith('models.') || action.startsWith('connections.')) {
    return [
      'model_connections',
      'model_routes',
      'models',
      'model_settings',
      'model_connection_quota',
      'connections',
      'settings',
    ];
  }
  if (action.startsWith('tools.') || action.startsWith('mcp.') || action.startsWith('apps.')) {
    return ['mcp_servers', 'mcp_server_optouts', 'grants', 'capability_refs', 'tool_receipts'];
  }
  if (action.startsWith('grants.')) {
    return ['grants', 'bots', 'flows', 'mcp_servers'];
  }
  if (action.startsWith('approvalRules.')) {
    return ['approval_rules'];
  }
  if (action.startsWith('vault.')) {
    return ['vault_entries'];
  }
  if (action.startsWith('ssh.')) {
    return ['ssh_hosts', 'settings'];
  }
  if (action.startsWith('webhooks.')) {
    return ['inbound_webhooks'];
  }
  if (action.startsWith('skills.')) {
    return ['skills', 'skill_optouts', 'capability_refs'];
  }
  if (action.startsWith('channels.')) {
    return ['channels', 'channel_approval_cards', 'bots'];
  }
  if (action.startsWith('remoteClients.')) {
    return ['remote_clients'];
  }
  if (action === 'remote.listLocalAclTargets') {
    return ['bots', 'group_chats', 'flows', 'projects'];
  }
  if (action.startsWith('remote.')) {
    return [
      'remote_devices',
      'remote_grants',
      'remote_settings',
      'remote_principals',
      'remote_audit_logs',
      'remote_identity',
      'remote_push_registrations',
    ];
  }
  if (action.startsWith('browser.')) {
    return ['browser_profiles', 'browser_settings', 'browser', 'browser:dock'];
  }
  if (action.startsWith('terminals.')) {
    return ['terminals', 'terminals:changed'];
  }
  if (action.startsWith('embeddings.')) {
    return ['embedding_settings'];
  }
  if (action.startsWith('webSearch.')) {
    return ['web_search_settings', 'model_connections'];
  }
  if (action.startsWith('computer.')) {
    return ['computer_use_settings', 'computer_use_optouts', 'grants'];
  }
  if (action.startsWith('dictation.')) {
    return ['dictation_settings', 'connections'];
  }
  if (action.startsWith('localApi.')) {
    return ['local_api_settings', 'local_api_clients'];
  }
  if (action.startsWith('artifacts.')) {
    return ['artifacts', 'runs'];
  }
  if (action.startsWith('attachments.')) {
    return ['attachments'];
  }
  if (action.startsWith('updates.')) return ['settings', 'updates'];
  if (action.startsWith('settings.')) {
    return ['settings'];
  }
  return null;
}

/** Returns minimum debounce window (ms) for a watched query action. */
export function inferWatchDebounceMs(action: string): number {
  if (action.startsWith('usage.')) return 1_500;
  if (action.startsWith('workspace.') || action.startsWith('workspaceFiles.')) return 400;
  if (action.startsWith('inbox.')) return 250;
  return 100;
}

/** Determines whether an incoming `tidehand:changed` event should refresh a watched query. */
export function shouldRefreshForScopes(
  watchedScopes: readonly string[] | null,
  event: { scopes?: readonly string[]; hostContextChanged?: boolean; runtime?: unknown },
): boolean {
  if (event.runtime) return false;
  if (event.hostContextChanged) return true;
  if (!watchedScopes) return true;
  const incoming = event.scopes;
  // Unscoped change event (e.g. remote host generic refresh) safely refreshes all watchers.
  if (!incoming || incoming.length === 0) return true;
  for (let i = 0; i < incoming.length; i++) {
    if (watchedScopes.includes(incoming[i]!)) return true;
  }
  return false;
}
