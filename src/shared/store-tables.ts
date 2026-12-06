import type { ApprovalRuleRecord, ControlActionRecord, Data, Item, Run, TurnChangeSetSummary } from './host';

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
  title?: string;
  archived?: boolean;
  createdAt?: number;
  updatedAt?: number;
};

export type StoredMessageRecord = Item & {
  botId?: string;
  sessionId?: string;
  role?: string;
  text?: string;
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

/**
 * Canonical SQLite store scope -> record type map.
 * Every key in this interface MUST match an actual `records.scope` value used
 * by `src/main/` production code (verified by `action-contracts-parity.test.ts`).
 */
export interface StoreTableRecordMap {
  bots: StoredBotRecord;
  flows: StoredFlowRecord;
  bot_sessions: StoredSessionRecord;
  messages: StoredMessageRecord;
  runs: Run;
  attention_requests: StoredAttentionRecord;
  schedules: StoredScheduleRecord;
  schedule_occurrences: Item & { ruleId?: string; nominalLocal?: string; runId?: string };
  control_actions: ControlActionRecord;
  approval_rules: ApprovalRuleRecord;
  turn_change_sets: TurnChangeSetSummary;
  tool_receipts: StoredToolReceiptRecord;
  group_chats: StoredGroupChatRecord;
  group_sessions: Item & { groupChatId?: string; title?: string };
  group_messages: Item & { groupChatId?: string; groupSessionId?: string; text?: string };
  memories: Item & { botId?: string; content?: string; tier?: string };
  memory_candidates: Item & { botId?: string; content?: string; status?: string };
  session_compactions: Item & {
    botId?: string;
    sessionId?: string;
    summary?: string;
    coveredUntilSeq?: number;
  };
  skills: Item & { slug?: string; name?: string; enabled?: boolean };
  mcp_servers: Item & { name?: string; enabled?: boolean };
  attachments: Item & { name?: string; mimeType?: string; size?: number };
  artifacts: Item & { runId?: string; title?: string; kind?: string };
  bot_groups: Item & { name?: string; order?: number };
  flow_groups: Item & { name?: string; order?: number };
  model_connections: Item & { kind?: string; name?: string; enabled?: boolean };
  grants: Item & { executor?: { kind: 'bot' | 'flow'; id: string }; toolName?: string };
  channels: Item & { kind?: string; name?: string; enabled?: boolean };
  inbound_webhooks: Item & { name?: string; enabled?: boolean };
  settings: Item;
}

export type KnownStoreTable = keyof StoreTableRecordMap;

/** Runtime list of every key declared in `StoreTableRecordMap` for parity verification. */
export const KNOWN_STORE_TABLES: readonly KnownStoreTable[] = [
  'bots',
  'flows',
  'bot_sessions',
  'messages',
  'runs',
  'attention_requests',
  'schedules',
  'schedule_occurrences',
  'control_actions',
  'approval_rules',
  'turn_change_sets',
  'tool_receipts',
  'group_chats',
  'group_sessions',
  'group_messages',
  'memories',
  'memory_candidates',
  'session_compactions',
  'skills',
  'mcp_servers',
  'attachments',
  'artifacts',
  'bot_groups',
  'flow_groups',
  'model_connections',
  'grants',
  'channels',
  'inbound_webhooks',
  'settings',
] as const;
