import type { ProjectReadingPosition, ProjectSnippet } from '@tidehand/remote-protocol';
import type { EmbeddingSettingsRecord } from './embeddings';
import type { ApprovalRuleRecord, ControlActionRecord, Data, Item, TurnChangeSetSummary } from './host-primitives';
import type { Run } from './host-run';
import type { InstalledPluginRecord } from './plugins';
import type { InstalledScenarioPackRecord } from './scenario-packs';
import type {
  ProjectAutomationConsentRecord,
  ProjectFileIndexRecord,
  ProjectMemoryProposalRecord,
  ProjectRecord,
  ProjectRemovalTombstoneRecord,
} from './projects';
import type { TrustedLanEndpoint } from './trusted-lan';

/**
 * Minimal structural record definitions for core SQLite store scopes.
 * Each extends `Item` so existing dynamic field reads remain 100% compatible
 * while giving `store.get` / `store.list` / `store.put` concrete default types.
 */
export type StoredBotRecord = Item & {
  name?: string;
  role?: string;
  workspacePath?: string;
  allowShell?: boolean;
  permissionPolicy?: string;
  historyEpoch?: number;
  archived?: boolean;
};

export type StoredFlowRecord = Item & {
  name?: string;
  goal?: string;
  workspacePath?: string;
  allowShell?: boolean;
  permissionPolicy?: string;
  steps?: Data[];
  archived?: boolean;
};

export type StoredSessionRecord = Item & {
  botId?: string;
  projectId?: string;
  /** Sticky isolation marker stamped when created in or detached from a privacyIsolated project. */
  privacyIsolated?: boolean;
  title?: string;
  purpose?: 'chat' | 'schedule' | 'call' | 'channel';
  archived?: boolean;
  pinned?: boolean;
  historyEpoch?: number;
  planMode?: boolean;
  lastReadAt?: number;
  readByPrincipal?: Record<string, number>;
  lastAssistantMessageAt?: number;
  referencedRelPaths?: string[];
  rolloverFromSessionId?: string;
  forkedFromSessionId?: string;
  handoffSummary?: string;
  createdAt?: number;
  updatedAt?: number;
};

export type StoredMessageRecord = Item & {
  botId?: string;
  sessionId?: string;
  role?: string;
  kind?: string;
  text?: string;
  cardAction?: unknown;
  createdAt?: number;
};

export type StoredAttentionRecord = Item & {
  runId?: string;
  kind?: string;
  status?: string;
  details?: Data;
  createdAt?: number;
};

export type StoredScheduleRecord = Item & {
  name?: string;
  enabled?: boolean;
  executor?: { kind: 'bot' | 'flow'; id: string };
  cron?: string;
};

export type StoredToolReceiptRecord = Item & {
  runId?: string;
  toolName?: string;
  status?: string;
  summary?: string;
  createdAt?: number;
};

export type StoredGroupChatRecord = Item & {
  name?: string;
  memberBotIds?: string[];
  archived?: boolean;
};

export type ChannelOutboundDeliveryRecord = Item & {
  id: string;
  kind?: 'inbound_reply' | 'delegation_wakeup' | 'schedule_push' | 'outbound_tool';
  channelId: string;
  channelName?: string;
  platform?: string;
  chatId?: string;
  runId?: string;
  scheduleId?: string;
  inboundMessageId?: string;
  messageId?: string;
  mirroredMessageId?: string;
  status?: 'sending' | 'sent' | 'failed';
  errorCode?: string;
  claimOwner?: string;
  sentAt?: number;
  deliveredAt?: number;
  failedAt?: number;
};

/**
 * Complete canonical SQLite store scope -> record type map covering every production
 * `records.scope` table across `src/main/` (enforced by parity test).
 */
export interface ProjectWriteReceipt {
  aclVersion?: number;
  id: string;
  at: number;
  kind: 'append' | 'create' | 'write' | 'rename' | 'move' | 'trash';
  previousPath?: string;
  entryKind?: 'file' | 'dir';
  batchId?: string;
  links?: Array<{ path: string; id: string; after: string }>;
  hash: string;
  state: 'pending' | 'committed' | 'undone' | 'conflict';
  relPath: string;
  sha256: string;
  beforeSha256: string;
  treeContent?: string;
  restoredVersion?: string;
  range?: { start: number; size: number };
  undoUntil?: number;
  result?: { kind?: string; bytes?: number; mtimeMs?: number; created?: boolean };
}
export interface StoreTableRecordMap {
  app_settings: Item;
  approval_rules: ApprovalRuleRecord;
  artifacts: Item & { runId?: string; title?: string; kind?: string };
  async_bot_tasks: Item & { parentBotId?: string; targetBotId?: string; childRunId?: string; status?: string };
  attachments: Item & { name?: string; mimeType?: string; size?: number };
  attention_requests: StoredAttentionRecord;
  attention_responses: Item & { requestId?: string; decision?: string };
  bot_groups: Item & { name?: string; order?: number };
  bot_sessions: StoredSessionRecord;
  bots: StoredBotRecord;
  browser_profiles: Item & { name?: string; mode?: string };
  browser_settings: Item & { enabled?: boolean };
  capability_refs: Item & { skillId?: string; required?: boolean; executor?: { kind: string; id: string } };
  channel_approval_cards: Item & {
    attentionId?: string;
    channelId?: string;
    chatId?: string;
    messageId?: string;
    runId?: string;
    groupOrigin?: boolean;
    ownerOnly?: boolean;
  };
  channel_outbound_deliveries: ChannelOutboundDeliveryRecord;
  channel_status_posts: Item & {
    channelId: string;
    platform: string;
    chatId: string;
    runId: string;
    messageId?: string;
    streamId?: string;
    threadId?: string;
    createdAt: number;
  };
  channel_thread_roots: Item & {
    channelId: string;
    threadId: string;
    rootMessageId: string;
    updatedAt: number;
  };
  channels: Item & { kind?: string; name?: string; enabled?: boolean };
  computer_use_settings: Item & { enabled?: boolean };
  connections: Item & { kind?: string; name?: string };
  control_actions: ControlActionRecord;
  conversation_requests: Item & { botId?: string; sessionId?: string; messageId?: string; runId?: string };
  embedding_settings: EmbeddingSettingsRecord;
  event_waits: Item & { botId?: string; status?: string };
  flow_creation_receipts: Item & { flowId?: string };
  flow_definition_versions: Item & { flowId?: string; version?: number };
  flow_groups: Item & { name?: string; order?: number };
  flow_guard_state: Item & { flowId?: string };
  flow_no_update_stage: Item & { flowId?: string };
  schedule_failure_stage: Item & { reason?: string };
  flow_optimization_suggestions: Item & { flowId?: string; status?: string };
  flow_retrospective_state: Item & { flowId?: string };
  flow_builder_messages: Item & { flowId?: string };
  flow_tool_steps: Item & { runId?: string; stepId?: string };
  flows: StoredFlowRecord;
  follow_up_settings: Item;
  follow_ups: Item & { botId?: string; status?: string };
  global_user_profile: Item & { displayName?: string; version?: number };
  grants: Item & { executor?: { kind: 'bot' | 'flow'; id: string }; toolName?: string };
  group_chats: StoredGroupChatRecord;
  group_messages: Item & { groupChatId?: string; groupSessionId?: string; text?: string };
  group_rounds: Item & { groupChatId?: string; groupSessionId?: string };
  group_sessions: Item & { groupChatId?: string; projectId?: string; privacyIsolated?: boolean; title?: string };
  harness_sessions: Item & { connectionId?: string; modelId?: string; fingerprint?: string; handle?: string };
  host_migrations: Item & { appliedAt?: number };
  host_security_alerts: Item & { kind?: string; createdAt?: number };
  inbound_webhooks: Item & { name?: string; enabled?: boolean };
  inbox_triage: Item & { principalId?: string; updatedAt?: number };
  installed_plugins: InstalledPluginRecord;
  installed_scenario_packs: InstalledScenarioPackRecord;
  mcp_outbound_grants: Item & { name?: string; revoked?: boolean };
  mcp_outbound_settings: Item & { enabled?: boolean; preferredPort?: number };
  mcp_server_optouts: Item & { serverId?: string; executor?: { kind: string; id: string } };
  mcp_servers: Item & { name?: string; enabled?: boolean };
  memories: Item & { botId?: string; content?: string; tier?: string };
  memory_candidate_stage: Item & { botId?: string };
  memory_candidates: Item & { botId?: string; content?: string; status?: string };
  memory_change_log: Item & { botId?: string; epoch?: number; memoryId?: string };
  memory_curation_batches: Item & { botId?: string; status?: string; createdAt?: number };
  memory_curation_state: Item & { botId?: string; enabled?: boolean };
  memory_epochs: Item & { epoch?: number };
  memory_readd_guards: Item & { botId?: string; sourceMemoryId?: string; expiresAt?: number };
  memory_review_cursors: Item & { botId?: string };
  memory_review_settings: Item;
  memory_reviews: Item & { botId?: string; status?: string };
  memory_revisions: Item & { memoryId?: string };
  memory_session_snapshots: Item & { botId?: string; sessionId?: string; compactionKey?: string };
  messages: StoredMessageRecord;
  model_cache_compat: Item & { routeKey?: string; allowPromptCache?: boolean };
  model_connection_quota: Item & { connectionId?: string; observedAt?: number; blocked?: boolean };
  model_connections: Item & { kind?: string; name?: string; enabled?: boolean };
  model_routes: Item & { name?: string; kind?: string; candidates?: Data[] };
  model_settings: Item;
  onboarding_tasks: Item & { botId: string; sessionId: string; runId: string; identityEpoch: number };
  models: Item & { connectionId?: string; modelId?: string; contextWindow?: number };
  notification_deliveries: Item & { key?: string; sentAt?: number };
  pending_briefings: Item & { botId?: string; sessionId?: string };
  proactive_configs: Item & { botId?: string; enabled?: boolean };
  project_automation_consents: ProjectAutomationConsentRecord;
  project_file_index: ProjectFileIndexRecord;
  project_memory_proposals: ProjectMemoryProposalRecord;
  project_reading: Item & { projectId: string; version: number; positions: ProjectReadingPosition[] };
  project_removal_tombstones: ProjectRemovalTombstoneRecord;
  project_write_receipts: Item & { projectId: string; receipts: ProjectWriteReceipt[] };
  project_snippets: Item & { projectId: string; snippets: (ProjectSnippet & { mutation?: string })[] };
  projects: ProjectRecord;
  remote_devices: Item & { deviceId?: string; principalId?: string; status?: string };
  remote_settings: Item;
  run_attempts: Item & { runId?: string };
  run_requests: Item & { runId?: string };
  runs: Run;
  schedule_digests: Item & { scheduleId?: string; updatedAt?: number };
  schedule_occurrences: Item & { ruleId?: string; nominalLocal?: string; runId?: string };
  schedule_open_item_stage: Item & { sessionId?: string };
  schedule_open_items: Item & { sessionId?: string };
  schedules: StoredScheduleRecord;
  secret_material: Item;
  session_compaction_guards: Item & { sessionId?: string };
  session_compactions: Item & {
    botId?: string;
    sessionId?: string;
    summary?: string;
    coveredUntilSeq?: number;
  };
  settings: Item;
  sidebar_prefs: Item;
  skill_learning_settings: Item & { enabled?: boolean; version?: number; updatedAt?: number };
  skill_learning_suggestions: Item & { botId?: string; sessionId?: string; status?: string };
  skill_optouts: Item & { skillId?: string; executor?: { kind: string; id: string } };
  skills: Item & { slug?: string; name?: string; enabled?: boolean };
  ssh_hosts: Item & { alias?: string; host?: string };
  subagent_executions: Item & { parentRunId?: string; childRunId?: string; role?: string; status?: string };
  tool_receipts: StoredToolReceiptRecord;
  trusted_lan_endpoints: TrustedLanEndpoint;
  turn_change_sets: TurnChangeSetSummary;
  turn_context_states: Item & { delivered?: Record<string, string>; updatedAt?: number };
  usage_ledger: Item & { runId?: string };
  web_search_settings: Item;
  workspace_doc_snapshots: Item & { botId?: string; sessionId?: string; compactionKey?: string };
  workspace_watchers: Item & { botId?: string; enabled?: boolean };
}

export type KnownStoreTable = keyof StoreTableRecordMap;
export type StoreTableName = KnownStoreTable;

/** Runtime list of every key declared in `StoreTableRecordMap` for parity verification. */
export const KNOWN_STORE_TABLES: readonly KnownStoreTable[] = [
  'app_settings',
  'approval_rules',
  'artifacts',
  'async_bot_tasks',
  'attachments',
  'attention_requests',
  'attention_responses',
  'bot_groups',
  'bot_sessions',
  'bots',
  'browser_profiles',
  'browser_settings',
  'capability_refs',
  'channel_approval_cards',
  'channel_outbound_deliveries',
  'channel_status_posts',
  'channel_thread_roots',
  'channels',
  'computer_use_settings',
  'connections',
  'control_actions',
  'conversation_requests',
  'embedding_settings',
  'event_waits',
  'flow_creation_receipts',
  'flow_definition_versions',
  'flow_groups',
  'flow_guard_state',
  'flow_no_update_stage',
  'schedule_failure_stage',
  'flow_optimization_suggestions',
  'flow_retrospective_state',
  'flow_builder_messages',
  'flow_tool_steps',
  'flows',
  'follow_up_settings',
  'follow_ups',
  'global_user_profile',
  'grants',
  'group_chats',
  'group_messages',
  'group_rounds',
  'group_sessions',
  'harness_sessions',
  'host_migrations',
  'host_security_alerts',
  'inbound_webhooks',
  'inbox_triage',
  'installed_plugins',
  'installed_scenario_packs',
  'mcp_outbound_grants',
  'mcp_outbound_settings',
  'mcp_server_optouts',
  'mcp_servers',
  'memories',
  'memory_candidate_stage',
  'memory_candidates',
  'memory_epochs',
  'memory_review_cursors',
  'memory_review_settings',
  'memory_reviews',
  'memory_revisions',
  'memory_session_snapshots',
  'messages',
  'model_cache_compat',
  'model_connection_quota',
  'model_connections',
  'model_routes',
  'model_settings',
  'onboarding_tasks',
  'models',
  'notification_deliveries',
  'pending_briefings',
  'proactive_configs',
  'project_automation_consents',
  'project_file_index',
  'project_memory_proposals',
  'project_reading',
  'project_removal_tombstones',
  'project_write_receipts',
  'project_snippets',
  'projects',
  'remote_devices',
  'remote_settings',
  'run_attempts',
  'run_requests',
  'runs',
  'schedule_digests',
  'schedule_occurrences',
  'schedule_open_item_stage',
  'schedule_open_items',
  'schedules',
  'secret_material',
  'session_compaction_guards',
  'session_compactions',
  'settings',
  'sidebar_prefs',
  'skill_learning_settings',
  'skill_learning_suggestions',
  'skill_optouts',
  'skills',
  'ssh_hosts',
  'subagent_executions',
  'tool_receipts',
  'trusted_lan_endpoints',
  'turn_change_sets',
  'turn_context_states',
  'usage_ledger',
  'web_search_settings',
  'workspace_doc_snapshots',
  'workspace_watchers',
] as const;

/** Typed scope constants so production callers never misspell SQLite table names. */
export const STORE_TABLES: Readonly<{ [K in KnownStoreTable]: K }> = Object.freeze(
  Object.fromEntries(KNOWN_STORE_TABLES.map((name) => [name, name])) as { [K in KnownStoreTable]: K },
);
